import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,rmSync,statSync} from 'node:fs';import {join} from 'node:path';import {tmpdir} from 'node:os';import {spawnSync} from 'node:child_process';import {fileURLToPath} from 'node:url';
import {observeGradleBuild,observeGradleWithMavenRetry} from '../scripts/qa/android-native-isolated/observe-gradle-build.mjs';
const source='2b45ad17b73607f8048a3d958a45b23616aee19c',cli=fileURLToPath(new URL('../scripts/qa/android-native-isolated/observe-gradle-build.mjs',import.meta.url)),url='https://repo.maven.apache.org/maven2/com/google/errorprone/error_prone_annotations/2.3.1/error_prone_annotations-2.3.1.pom';
function fixture(t,{lines=[],exit=37,large=false,many=false,infoOnly=false}={}){
 const cwd=mkdtempSync(join(tmpdir(),'native-gradle-observer-'));t.after(()=>rmSync(cwd,{recursive:true,force:true}));const output=join(cwd,'artifacts/android-native-isolated/gradle-build-observation'),calls=join(cwd,'invocations.jsonl'),fake=join(cwd,'fake-gradle.mjs');
 writeFileSync(fake,`import fs from 'node:fs';fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(process.argv.slice(2))+'\\n');const lines=${JSON.stringify(lines)};if(${infoOnly}&&!process.argv.includes('--info'))process.stdout.write('Could not find com.google.errorprone:error_prone_annotations:2.3.1.\\n');else for(const [i,line] of lines.entries())(i%2?process.stderr:process.stdout).write(line+'\\n');if(${large})process.stdout.write('X'.repeat(2*1024*1024)+'SYNTHETIC_OVERSIZE_SECRET\\n');if(${many})for(let i=0;i<3000;i++)process.stdout.write(${JSON.stringify(`Resource missing. [HTTP GET: ${url}]\n`)});process.exitCode=${exit};`);
 return{cwd,output,calls,fake,async run(){const result=await observeGradleBuild({command:process.execPath,args:[fake],cwd,output,source});assert.equal(readFileSync(calls,'utf8').trim().split('\n').length,1,'Exactly one build invocation, no retry');return result;},stored(){return JSON.parse(readFileSync(join(output,'gradle-build.json'),'utf8'));}};
}
test('real child build boundary retains safe public HTTP status, unknown status and exit failure in one invocation',async t=>{
 const f=fixture(t,{infoOnly:true,lines:[`Failed to get resource: GET. [HTTP HTTP/1.1 503 Service Unavailable: ${url})]`,`Could not find com.google.errorprone:error_prone_annotations:2.3.1.`,`- ${url}`]});const r=await f.run(),stored=f.stored();
 assert.equal(r.exitCode,37);assert.equal(r.buildSucceeded,false);assert.equal(stored.nativeAcceptance,false);assert.equal(stored.invocations,1);assert.ok(stored.events.some(e=>e.url===url&&e.httpStatus===503));assert.ok(stored.events.some(e=>e.kind==='unresolved-coordinate'&&e.httpStatus===null));assert.ok(stored.events.some(e=>e.kind==='searched-resource'&&e.httpStatus===null));assert.match(stored.failureCategory,/unknown/);const args=JSON.parse(readFileSync(f.calls,'utf8').trim());assert.ok(args.includes('--info'));assert.ok(args.includes('--stacktrace'));assert.ok(args.includes('--console=plain'));
});
test('credentials, query tokens, private repositories, private paths and arbitrary environment never reach artifact or CLI console',t=>{
 const secret='SYNTHETIC_CREDENTIAL_TOKEN_903',privatePath='/private/internal/'+secret;
 const f=fixture(t,{lines:[`Resource missing. [HTTP GET: ${url}?token=${secret}]`,`Resource missing. [HTTP GET: ${url.replace('https://','https://user:'+secret+'@')}]`,`Resource missing. [HTTP GET: https://private.registry.test/${secret}]`,`Resource missing. [HTTP GET: https://repo.maven.apache.org/maven2/private/${secret}.pom]`,`Resource missing. [HTTP GET: ${url}#${secret}]`,`Resource missing. [HTTP GET: ${url.replace('/com/','/%63om/')}?${secret}]`,`Resource missing. [HTTP GET: ${url.replace('repo.maven.apache.org','repo.maven.apache.org.evil.test')}/${secret}]`,`Authorization: Bearer ${secret}`,`Cookie: session=${secret}`,`proxyPassword=${secret}`,`${privatePath}`,`java.net.UnknownHostException: ${secret}`,`Could not GET '${url}'. Received status code 429 from server: ${secret}`,`Failed to get resource: GET. [HTTP HTTP/1.1 503 ${secret}: ${url})]`,...Array.from({length:300},(_,i)=>`Could not find com.private.${secret}:artifact${i}:2.3.1.`),...Array.from({length:300},(_,i)=>`Resource missing. [HTTP GET: https://private${i}.registry.test/${secret}]`)]});
 const result=spawnSync(process.execPath,[cli,'--cwd',f.cwd,'--output',f.output,'--source',source,'--',process.execPath,f.fake],{encoding:'utf8',env:{...process.env,OBSERVATION_SYNTHETIC_TOKEN:secret},timeout:5000,windowsHide:true});assert.equal(result.status,37);const names=readdirSync(f.output,{recursive:true}),all=names.join('\n')+names.filter(name=>statSync(join(f.output,name)).isFile()).map(name=>readFileSync(join(f.output,name),'utf8')).join('\n')+result.stdout+result.stderr;assert.ok(!all.includes(secret));assert.ok(!all.includes(privatePath));assert.ok(!all.includes('private.registry'));assert.ok(!all.includes('Authorization'));assert.ok(!all.includes('Cookie'));assert.equal(f.stored().coverage.protectedURLs,307);assert.ok(f.stored().coverage.unknownLines>=303);assert.ok(f.stored().events.some(e=>e.httpStatus===429));assert.ok(f.stored().events.some(e=>e.httpStatus===503));assert.ok(f.stored().events.some(e=>e.exceptionType==='java.net.UnknownHostException'));assert.equal(readFileSync(f.calls,'utf8').trim().split('\n').length,1);
});
test('oversized lines and event floods are bounded, explicitly partial and do not replace failed or successful build status',async t=>{
 for(const exit of [37,0]){const f=fixture(t,{large:true,many:true,exit}),r=await f.run();const bytes=statSync(join(f.output,'gradle-build.json')).size;assert.ok(bytes<=512*1024);assert.equal(r.exitCode,exit);assert.equal(r.buildSucceeded,exit===0);assert.equal(r.coverage.overlongLines,1);assert.equal(r.coverage.eventCapHit,true);assert.equal(r.coverage.diagnosticComplete,false);assert.ok(r.events.length<=1000);assert.ok(!readFileSync(join(f.output,'gradle-build.json'),'utf8').includes('SYNTHETIC_OVERSIZE_SECRET'));}
});
test('missing-resource messages and unknown network status cannot turn a successful child build into failure or Native acceptance',async t=>{
 const f=fixture(t,{exit:0,lines:[`Resource missing. [HTTP GET: ${url.replace('https://repo.maven.apache.org/maven2/','https://dl.google.com/dl/android/maven2/')}]`,`Could not find com.google.errorprone:error_prone_annotations:2.3.1.`]}),r=await f.run();assert.equal(r.exitCode,0);assert.equal(r.buildSucceeded,true);assert.equal(r.failureCategory,null);assert.equal(r.nativeAcceptance,false);assert.equal(r.events[0].httpStatus,null);assert.equal(r.events[0].inferredHTTPStatus,404);
 const g=fixture(t,{exit:0,lines:['Unclassified network message with no HTTP status']});const child=spawnSync(process.execPath,[cli,'--cwd',g.cwd,'--output',g.output,'--source',source,'--',process.execPath,g.fake],{encoding:'utf8',timeout:5000,windowsHide:true});assert.equal(child.status,0);assert.equal(g.stored().buildSucceeded,true);assert.equal(g.stored().nativeAcceptance,false);assert.equal(g.stored().events.length,0);assert.ok(g.stored().coverage.unknownLines>0);
});
test('diagnostic write failure preserves actual build status and cannot overwrite existing evidence',async t=>{
 const f=fixture(t,{exit:0});mkdirSync(f.output,{recursive:true});writeFileSync(join(f.output,'gradle-build.json'),'existing evidence');const r=await f.run();assert.equal(r.exitCode,0);assert.equal(r.buildSucceeded,true);assert.equal(r.diagnosticSaved,false);assert.equal(readFileSync(join(f.output,'gradle-build.json'),'utf8'),'existing evidence');
});
test('actual workflow build boundary uses the observer, preserves one assembleDebug and emits no raw dependency log',t=>{
 const f=fixture(t,{infoOnly:true,lines:[`Failed to get resource: GET. [HTTP HTTP/1.1 503 Service Unavailable: ${url})]`]}),workflow=readFileSync(new URL('../.github/workflows/android-native-parity-qa.yml',import.meta.url),'utf8');mkdirSync(join(f.cwd,'android'));const start=workflow.indexOf('          (cd android && bash ./gradlew assembleDebug'),helper=workflow.indexOf('          node scripts/qa/android-native-isolated/observe-gradle-build.mjs');let command;
 if(start>=0)command=workflow.slice(start).split(/\r?\n/)[0].trim().replace('bash ./gradlew',`"${process.execPath.replaceAll('\\','/')}" "${f.fake.replaceAll('\\','/')}"`);
 else {assert.ok(helper>=0);command=workflow.slice(helper,workflow.indexOf('          python3 scripts/qa/android-native-isolated/audit-apk.py',helper)).split(/\r?\n/).map(x=>x.replace(/^          /,'')).join('\n').replace('node scripts/qa/android-native-isolated/observe-gradle-build.mjs',`"${process.execPath.replaceAll('\\','/')}" "${cli.replaceAll('\\','/')}"`).replace('bash ./gradlew',`"${process.execPath.replaceAll('\\','/')}" "${f.fake.replaceAll('\\','/')}"`);}
 mkdirSync(join(f.cwd,'artifacts/android-native-isolated'),{recursive:true});const bash=process.platform==='win32'?'C:/Program Files/Git/bin/bash.exe':'/bin/bash',result=spawnSync(bash,['-c',command],{cwd:f.cwd,env:{...process.env,ANDROID_QA_SOURCE:source,ANDROID_USER_HOME:f.cwd},encoding:'utf8',timeout:5000,windowsHide:true});assert.equal(result.error,undefined);assert.equal(result.status,37);assert.equal(readFileSync(f.calls,'utf8').trim().split('\n').length,1);
 assert.ok(readdirSync(join(f.cwd,'artifacts/android-native-isolated')).includes('gradle-build-observation'),'Actual old boundary lacks bounded structured HTTP diagnostics');const r=f.stored();assert.ok(r.events.some(e=>e.url===url&&e.httpStatus===503));assert.equal(r.exitCode,37);assert.equal(r.nativeAcceptance,false);assert.ok(!result.stdout.includes('Service Unavailable'));
});

test('retries an observed Maven Central 429 once and preserves both reports', async t => {
  const f = fixture(t);
  const throttle = `Could not GET '${url}'. Received status code 429 from server: Too Many Requests`;
  writeFileSync(f.fake, `
    import { existsSync, writeFileSync } from 'node:fs';
    const marker = ${JSON.stringify(f.calls)};
    if (!existsSync(marker)) {
      writeFileSync(marker, 'first');
      console.error(${JSON.stringify(throttle)});
      process.exitCode = 1;
    }
  `);
  const waits = [];
  const report = await observeGradleWithMavenRetry(
    { command: process.execPath, args: [f.fake], cwd: f.cwd, output: f.output, source },
    async milliseconds => { waits.push(milliseconds); }
  );
  assert.deepEqual(waits, [45_000]);
  assert.equal(f.stored().exitCode, 1);
  assert.equal(report.exitCode, 0);
  assert.equal(report.buildSucceeded, true);
  assert.equal(report.nativeAcceptance, false);
  assert.equal(JSON.parse(readFileSync(join(f.output, 'retry', 'gradle-build.json'), 'utf8')).exitCode, 0);
});
