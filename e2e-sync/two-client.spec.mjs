import {test, expect, chromium, webkit, devices} from '@playwright/test';
import {recordBrowserErrors} from './browser-error-recorder.mjs';
import {isDeepStrictEqual} from 'node:util';
import {readFileSync} from 'node:fs';
import {repaymentModeFixture, stableRepaymentFixture, reversePaymentFixture, reverseObjectKeys} from '../tests/helpers/repaymentModeFixture.mjs';
import {selectRememberedSettlementPlan} from '../src/domain/settlementPlanMemory.mjs';
import {buildSharedEventState} from '../src/data/sharedEventStore.mjs';

// Two separate browser engines, cookies, storage, identities and caches.
// All remote traffic is intercepted. The fake backend implements CAS and
// identity-scoped reads, NOT real PostgreSQL triggers, RLS or push delivery.
const origin = 'https://two-client-fixture.supabase.co';
const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
const eventId = 'two-client-event', sharedId = 'two-client-canonical';
const key = 'isolated-test-space-key-abcdefghijklmnopqrstuvwxyz';
const headers = {'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, apikey, content-type, prefer, x-space-key',
  'access-control-allow-methods': 'GET, POST, PATCH, OPTIONS'};

async function fixture(testInfo, {withExpense = false, withClosedExpenseOrder = false, withRepaymentPlan = false, withStableRepaymentPlan = false, withReversePaymentPlan = false, withRoundedStablePlan = false, withPaidInstallments = false, paidEventOpen = false, withAliases = false, managingClient = 0, restaurant = false, withAccountLink = false, withInterruptedLink = false, withCompetingLinks = false, joiningClient = null, withSelfLeave = false} = {}) {
  const browsers = [];
  const contexts = [], pages = [], errorRecorders = [], errors = [], networkDiagnostics = [], unexpectedWrites = [], writes = [], requests = [], linkLogs = [];
  const blocked = new Set();
  const workspaceFailures = new Map();
  const membershipReadHolds = new Map();
  const accountLinkWriteHolds = new Map();
  const noteReceiptHolds = new Map();
  const expenseReceiptHolds = new Map();
  const transferReceiptHolds = new Map();
  const sharedWriteFailures = new Map(), rejectedSharedWrites = [];
  const inviteFailures = new Set(), inviteHolds = new Map(), inviteRequests = [];
  const activityFailures = new Set(), activityRequests = [], activityInbox = new Map();
  const secondaryHolds = new Map(), canonicalReadHolds = new Map();
  let barrier = null, conflicts = 0, rejectedSiblingWrites = 0;
  let clock = Date.now() - 60_000;
  const stamp = () => new Date(clock = Math.max(Date.now(), clock + 1)).toISOString();
  const version = new Date(clock).toISOString();
  const participants = ids.map((id, i) => ({id: `account-${id}`, displayName: i ? 'בודק אייפון' : 'בודק אנדרואיד',
    kind: 'user', accountLinked: true, avatarPreset: 'avatar-1', profileUpdatedAt: version}));
  if(withAliases) participants.forEach(participant => {participant.displayName='בודק סנכרון';});
  const event = {id: eventId, name: 'בדיקה מבודדת בשני מכשירים', eventType: 'standard', currency: 'ILS',
    participantIds: participants.map(p => p.id), adminIds: [participants[0].id],
    createdByParticipantId: participants[0].id, createdAt: version, updatedAt: version,
    statusUpdatedAt: version, settingsUpdatedAt: version, adminsCanEditOnly: false,
    locked: false, roundSettlementTransfers: false, directSettlementTransfers: false,
    notes: [], deletedNotes: [], expenses: [], transfers: [], activityLog: []};
  if (restaurant) event.eventType = 'restaurant';
  if(withAliases) {
    event.adminIds=[participants[managingClient].id];
    event.participantAliases=Object.fromEntries(participants.map((participant,i)=>[participant.id,`כינוי קודם ${i}`]));
  }
  if (withRepaymentPlan || withStableRepaymentPlan || withReversePaymentPlan) {
    const repayment = (withReversePaymentPlan ? reversePaymentFixture : withStableRepaymentPlan ? stableRepaymentFixture : repaymentModeFixture)([...participants.map(p=>p.id),'guest-c','guest-d']);
    participants.push(...repayment.participants.slice(2));
    Object.assign(event,{participantIds:participants.map(p=>p.id),adminIds:[participants[managingClient].id],
      expenses:repayment.events[0].expenses,transfers:repayment.events[0].transfers,
      directSettlementTransfers:repayment.events[0].directSettlementTransfers,settingsFieldUpdatedAt:{directSettlementTransfers:version}});
    if (withReversePaymentPlan) {
      event.transferStatusUpdates = repayment.events[0].transferStatusUpdates;
      for (const direct of [false, true]) {
        const chosen = selectRememberedSettlementPlan(event, participants, direct);
        expect(chosen.issues).toEqual([]);
        Object.assign(event, {transfers:chosen.transfers, settlementPlans:chosen.settlementPlans,
          directSettlementTransfers:direct});
      }
    }
  }
  if (withStableRepaymentPlan && withRoundedStablePlan) {
    event.roundSettlementTransfers = true;
    event.expenses[0].total += 50;
    event.expenses[0].payers[0].amount += 50;
    const first = selectRememberedSettlementPlan(event, participants, false);
    expect(first.issues).toEqual([]);
    event.settlementPlans = first.settlementPlans;
    event.transfers = first.transfers;
  }
  if (withExpense) event.expenses.push({id:'seed-expense',name:'הוצאה לבדיקת הגדרות',total:12000,
    payers:[{participantId:participants[0].id,amount:12000}], sharedByParticipantIds:participants.map(p=>p.id),
    createdByParticipantId:participants[0].id,updatedAt:version,kind:'shared'});
  if (withPaidInstallments) {
    // Two historical payments on one route, e.g. paying after each added expense.
    event.adminIds = [participants[managingClient].id];
    event.locked = !paidEventOpen; if(!paidEventOpen) event.closedAt = version;
    event.transfers = [0,1].map(i => ({id:`installment-${i}`,fromParticipantId:participants[1].id,
      toParticipantId:participants[0].id,amount:3000,status:'paid',statusUpdatedAt:version,
      markedPaidAt:version,markedPaidByParticipantId:participants[1].id}));
    event.transferStatusUpdates = event.transfers.map(t => ({id:t.id,status:'paid',updatedAt:version,
      markedAt:version,markedPaidByParticipantId:participants[1].id}));
  }
  if (withClosedExpenseOrder) {
    const expense=event.expenses[0];expect(expense.total).toBe(12000);
    event.expenses=['a','b'].map(s=>({...structuredClone(expense),id:'seed-expense-'+s,total:6000,payers:[{participantId:participants[0].id,amount:6000}]}));
  }
  if (withAccountLink) {
    const guest = {id:'guest-existing-person',displayName:'אורח לפני חיבור',kind:'guest'};
    participants.push(guest); event.participantIds.push(guest.id);
    event.expenses.push({id:'guest-expense',name:'הוצאה של האורח',total:9000,
      payers:[{participantId:guest.id,amount:9000}],sharedByParticipantIds:[participants[0].id,guest.id],
      createdByParticipantId:guest.id,updatedAt:version,kind:'shared'});
  }
  if (withCompetingLinks) event.adminIds = ids.map(id => `account-${id}`);
  if (joiningClient !== null) {
    event.participantIds = participants.filter((_, i) => i !== joiningClient).map(p => p.id);
    event.adminIds = [...event.participantIds];
    event.createdByParticipantId = event.adminIds[0];
  }
  const canonical = {id: sharedId, snapshot_kind: 'shared_event', updated_at: version,
    state: {currentParticipantId: '', participants, groups: [], events: [structuredClone(event)], deletedParticipants: []}};
  if (withReversePaymentPlan) canonical.state = reverseObjectKeys(canonical.state);
  let deletedEventMembers = new Set();
  const canReadCanonical = i => (canonical.state.events[0]?.participantIds.includes(`account-${ids[i]}`) &&
    (!withSelfLeave || !canonical.state.events[0]?.inactiveParticipantIds?.includes(`account-${ids[i]}`))) ||
    (canonical.state.deletedEvents?.some(item=>item.id===eventId) && deletedEventMembers.has(`account-${ids[i]}`));
  const personal = ids.map((id, i) => ({id: `two-client-workspace-${i}`, updated_at: version,
    state: {currentParticipantId: `account-${id}`, participants: structuredClone(participants),
      groups: [], friendContacts: [], deletedEvents: [], deletedParticipants: [],
      events: [{...structuredClone(event), sharedSpaceId: sharedId, sharedSpaceKey: key}]}}));
  if (withRoundedStablePlan) {
    personal[managingClient].state.participants.reverse();
    personal[managingClient].state.events[0].participantIds.reverse();
  }
  if (joiningClient !== null) personal[joiningClient].state.events = [];
  const sibling = withAccountLink && !withCompetingLinks ? {id:'unrelated-pending-space',snapshot_kind:'shared_event',updated_at:version,
    state:{currentParticipantId:'',participants:structuredClone(participants),groups:[],deletedParticipants:[],events:[{
      ...structuredClone(event),id:'unrelated-pending-event',name:'אירוע אחר שלא הסתנכרן',expenses:[],notes:[],transfers:[]}]}} : null;
  if (sibling) {
    const changed = {...structuredClone(sibling.state.events[0]),sharedSpaceId:sibling.id,sharedSpaceKey:key};
    changed.notes=[{id:'keep-pending-note',title:'שינוי ישן שנשאר בתור',body:'לא למחוק',createdAt:stamp(),updatedAt:stamp(),
      createdByParticipantId:participants[0].id,updatedByParticipantId:participants[0].id}];
    personal[0].state.events.push(changed);
  }
  const baseURL = testInfo.project.use.baseURL;
  const close = async () => {
    barrier?.release();
    for(const hold of membershipReadHolds.values()) hold.release();
    for(const hold of accountLinkWriteHolds.values()) hold.release();
    for(const hold of noteReceiptHolds.values()) hold.release();
    for(const hold of expenseReceiptHolds.values()) hold.release();
    for(const hold of transferReceiptHolds.values()) hold.release();
    for(const hold of inviteHolds.values()) hold.release();
    // These contexts were created explicitly. Dispose their pages and tracing
    // before terminating WebKit/Chromium; closing only the browser can leave
    // WebKit shutdown waiting after every application assertion has passed.
    // https://playwright.dev/docs/api/class-browser#browser-close
    const cleanup = await Promise.allSettled(contexts.map(context => context.close()));
    cleanup.push(...await Promise.allSettled(browsers.map(browser => browser.close())));
    const failures = cleanup.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, 'Two-client browser cleanup failed');
    if(networkDiagnostics.length) console.log(JSON.stringify({kind:'expected-fixture-network-diagnostics',diagnostics:networkDiagnostics}));
  };
  try {
  for (let i = 0; i < 2; i++) {
    browsers.push(await (i ? webkit : chromium).launch(i ? {} : { channel: 'chromium' }));
    const context = await browsers[i].newContext({...devices[i ? 'iPhone 13' : 'Pixel 5'],
      baseURL, locale: 'he-IL', timezoneId: 'Asia/Jerusalem', reducedMotion: 'reduce', serviceWorkers: 'block'});
    contexts.push(context);
    const errorRecorder=await recordBrowserErrors(context,{client:i,errors,diagnostics:networkDiagnostics,
      browserName:i?'webkit':'chromium',origin,inboxRecipientUserId:ids[i]});
    errorRecorders.push(errorRecorder);
    // WebKit's context-level offline switch can reject a request before route()
    // runs. Record only this client's deliberately disconnected requests so its
    // native diagnostic consumes one receipt for that exact aborted request.
    // Real error/unhandledrejection events remain unconditional test failures.
    const rememberOfflineRequest=request=>{
      if(blocked.has(i) && new URL(request.url()).origin===origin)errorRecorder.recordExpectedFailure(request);
    };
    context.on('request',rememberOfflineRequest);
    context.on('requestfailed',rememberOfflineRequest);
    const user = {id: ids[i], email: `qa-${i}@example.test`, app_metadata: {provider: 'google'},
      user_metadata: {full_name: participants[i].displayName, username: `two_client_${i}`,
        account_space_id: personal[i].id, account_space_key: key}};
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      const reply = (json, status = 200) => route.fulfill({headers, json, status});
      if (url.origin === new URL(baseURL).origin) {
        if(withClosedExpenseOrder && process.env.CLOSED_ORDER_BASELINE_SOURCE && url.pathname==='/src/data/sharedEventStore.mjs')return route.fulfill({contentType:'text/javascript',body:readFileSync(process.env.CLOSED_ORDER_BASELINE_SOURCE,'utf8')});
        if (url.pathname === '/api/config') return reply({publicUrl: baseURL, launch: {cloudStorageReady: true,authEmailDeliveryReady:true},
          storage: {mode: 'supabase', url: origin, anonKey: 'fixture-anon', table: 'app_snapshots'}});
        if (joiningClient !== null && url.pathname === '/api/event-invites/redeem') {
          const body=request.postDataJSON();
          if(request.headers().authorization !== `Bearer fixture-token-${i}`) return reply({code:'EVENT_INVITE_AUTH_REQUIRED'},401);
          if(body.eventId !== eventId || body.token !== 'a'.repeat(64)) return reply({code:'EVENT_INVITE_REVOKED'},410);
          inviteRequests.push({client:i,body});
          const hold=inviteHolds.get(i);
          if(hold){hold.arrived=true;await hold.ready;inviteHolds.delete(i);}
          if(inviteFailures.has(i))return reply({code:'EVENT_MEMBERSHIP_INDEX_PENDING',retryable:true},503);
          // Model the SQL transaction, verified independently in databaseIntegrity:
          // canonical membership and personal discovery commit before the response.
          const event=canonical.state.events[0], participantId=`account-${ids[i]}`;
          if(!event.participantIds.includes(participantId)) {
            event.participantIds.push(participantId);
            event.membershipUpdatedAt=stamp();
            event.membershipUpdatedAtByParticipant={...event.membershipUpdatedAtByParticipant,[participantId]:event.membershipUpdatedAt};
            canonical.updated_at=stamp();
          }
          if(!personal[i].state.events.some(item=>item.id===eventId)) {
            personal[i].state.events.push({...structuredClone(event),sharedSpaceId:sharedId,sharedSpaceKey:key});
            personal[i].updated_at=stamp();
          }
          return reply({eventId,spaceId:sharedId,spaceKey:key,kind:'open',atomic:true});
        }
        if (url.pathname === '/api/notifications/event-activity' && activityFailures.has(i)) {
          activityRequests.push({client:i,body:request.postDataJSON(),accepted:false});
          return reply({ok:false,code:'PUSH_UNAVAILABLE',retryable:true},503);
        }
        if (url.pathname === '/api/notifications/event-activity' && activityInbox.enabled) {
          const body=request.postDataJSON(), event=canonical.state.events[0];
          activityRequests.push({client:i,body,accepted:true});
          if(request.headers().authorization!==`Bearer fixture-token-${i}` || body.eventId!==event.id ||
             !event.expenses.some(expense=>expense.id===body.activityId && expense.createdByParticipantId===`account-${ids[i]}`)) {
            return reply({ok:false,code:'EVENT_ACTIVITY_NOT_ALLOWED'},403);
          }
          const recipient=1-i, itemKey=`${recipient}:${body.activityId}`;
          if(!activityInbox.has(itemKey))activityInbox.set(itemKey,{recipient,id:`inbox-${body.activityId}`,event_id:event.id,
            activity_id:body.activityId,kind:body.kind,title:'הוצאה חדשה באירוע',body:'בדיקת התראה לאחר שמירה',view:'event',
            created_at:new Date().toISOString(),read_at:null,action_url:''});
          return reply({ok:true,inboxRecipients:1,delivered:0,reason:'in-app-only'});
        }
        if (url.pathname.startsWith('/api/notifications/') || url.pathname === '/api/product-metrics') return reply({ok: true});
        if (url.pathname.startsWith('/api/') && !['/api/health'].includes(url.pathname)) {
          if (request.method() !== 'GET') unexpectedWrites.push({client: i, path: url.pathname});
          return reply({ok: true});
        }
        return route.continue();
      }
      if (url.origin !== origin) return route.abort('blockedbyclient');
      if (blocked.has(i)) {
        errorRecorder.recordExpectedFailure(request);
        return route.abort('internetdisconnected');
      }
      if (request.method() === 'OPTIONS') return route.fulfill({status: 204, headers});
      requests.push({client: i, method: request.method(), path: url.pathname, at: performance.now()});
      if(joiningClient !== null && url.pathname === '/auth/v1/settings')return reply({external:{email:true,google:false,apple:false}});
      if(joiningClient !== null && url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'password') {
        const body=request.postDataJSON();
        if(body.email !== user.email || body.password !== 'Synthetic-password-123!')return reply({message:'Invalid login credentials'},400);
        return reply({access_token:`fixture-token-${i}`,refresh_token:`fixture-refresh-${i}`,expires_in:3600,user});
      }
      if (request.headers().authorization !== `Bearer fixture-token-${i}`) return reply({message: 'Authentication required'}, 401);
      const secondaryKey=`${i}:${url.pathname.split('/').at(-1)}`;
      const secondaryHold=secondaryHolds.get(secondaryKey);
      if(secondaryHold && request.method()==='GET') {
        secondaryHolds.delete(secondaryKey); secondaryHold.arrived=true;
        await secondaryHold.ready;
      }
      if (url.pathname === '/auth/v1/user') return reply(user);
      if (url.pathname.endsWith('/notification_inbox') && activityInbox.enabled) {
        return reply([...activityInbox.values()].filter(item=>item.recipient===i));
      }
      if (url.pathname.endsWith('/ensure_account_workspace')) return reply({status: 'existing', workspaceId: personal[i].id});
      if (url.pathname.endsWith('/join_shared_event')) {
        // Match join_shared_event's explicit SQL 42501 response after self-leave.
        // A 200 false response concealed the distinction from a missing row.
        if (withSelfLeave && !canReadCanonical(i)) {
          return reply({code:'42501',message:'You are no longer a member of this event'},403);
        }
        return reply(Boolean(canReadCanonical(i)));
      }
      // These auxiliary RPCs are outside the sync journey but are invoked at
      // startup/expense save. Explicit inert fixtures, not a blanket write allowlist.
      if (url.pathname.endsWith('/get_referral_program_status')) return reply({status: 'unavailable'});
      if (url.pathname.endsWith('/qualify_referral')) return reply({status: 'unavailable'});
      // Opening an invitation exercises the slower authenticated bootstrap,
      // which verifies the existing username in addition to normal sync RPCs.
      if (joiningClient !== null && url.pathname.endsWith('/set_friend_username')) {
        const body=request.postDataJSON();
        if(body.p_username !== `two_client_${i}`) {unexpectedWrites.push({client:i,path:url.pathname,body});return reply({},400);}
        return reply({user_id:ids[i],username:`two_client_${i}`});
      }
      if (url.pathname.endsWith('/user_profiles')) {
        return reply(ids.map((id, index) => ({user_id: id, display_name: participants[index].displayName,
          username: `two_client_${index}`, username_customized: false, avatar_preset: 'avatar-1',
          avatar_image: null, avatar_image_updated_at: null, updated_at: version}))
          .filter(p => !url.searchParams.get('user_id')?.startsWith('eq.') || url.searchParams.get('user_id') === `eq.${p.user_id}`));
      }
      if (url.pathname.endsWith('/update_shared_event_snapshot')) {
        const body = request.postDataJSON();
        if (withSelfLeave && !canReadCanonical(i)) return reply({code:'42501',message:'Shared event update is not authorized'},403);
        if (body.p_snapshot_id === sharedId && sharedWriteFailures.has(i)) {
          rejectedSharedWrites.push({client:i,body});
          return reply({code:'42501',message:'Synthetic shared write denied'},sharedWriteFailures.get(i));
        }
        const linkHold = accountLinkWriteHolds.get(i);
        if (linkHold && body.p_snapshot_id === sharedId && body.p_state.events[0].participantAccountLinks?.length) {
          linkHold.arrived = true;
          await linkHold.ready;
          accountLinkWriteHolds.delete(i);
        }
        if (sibling && body.p_snapshot_id === sibling.id) {
          rejectedSiblingWrites++;
          return reply({code:'42501',message:'Synthetic unrelated event rejects its pending edit'},403);
        }
        if (barrier) {
          const current = barrier;
          if (++current.arrivals === 2) { barrier = null; current.release(); }
          await current.ready;
        }
        if (body.p_snapshot_id !== sharedId) return reply({message: 'Unexpected snapshot'}, 403);
        if (body.p_expected_updated_at !== canonical.updated_at) { conflicts++; return reply({status: 'conflict'}); }
        if(withClosedExpenseOrder && canonical.state.events[0].locked &&
          !isDeepStrictEqual(body.p_state.events[0]?.expenses,canonical.state.events[0].expenses)) {
          rejectedSharedWrites.push({client:i,body,reason:'locked-expense-mutation'});
          return reply({code:'42501',message:'Expenses cannot be changed while the event is locked'},403);
        }
        if(body.p_state.deletedEvents?.some(item=>item.id===eventId) && body.p_state.events.length===0) {
          // Real role/paid-history enforcement is covered by databaseIntegrity.
          if(!canonical.state.events[0]?.adminIds.includes(`account-${ids[i]}`) || body.p_state.participants.length)
            return reply({message:'Shared event deletion is not authorized'},403);
          deletedEventMembers=new Set(canonical.state.events[0].participantIds);
        }
        canonical.state = withReversePaymentPlan ? reverseObjectKeys(body.p_state) : structuredClone(body.p_state);
        canonical.updated_at = stamp();
        writes.push({client: i, at: performance.now(), version: canonical.updated_at, event: structuredClone(canonical.state.events[0]),
          deletedEvents:structuredClone(canonical.state.deletedEvents ?? [])});
        const receipt = {status: 'updated', updatedAt: canonical.updated_at};
        const transferHold = transferReceiptHolds.get(i);
        if (transferHold && canonical.state.events[0].transfers.some(transfer => transfer.status === 'paid')) {
          transferReceiptHolds.delete(i);
          transferHold.arrived = true;
          await transferHold.ready;
        }
        const expenseHold = expenseReceiptHolds.get(i);
        if (expenseHold && expenseHold.matches(canonical.state.events[0].expenses)) {
          expenseReceiptHolds.delete(i);
          expenseHold.arrived = true;
          // Restart as soon as the server commits, before the bounded 350ms
          // foreground wait acknowledges the durable save to this editor.
          expenseHold.reloaded = errorRecorders[i].withDocumentReload(pages[i],()=>pages[i].reload());
          await expenseHold.ready;
        }
        const noteHold = noteReceiptHolds.get(i);
        if (noteHold && canonical.state.events[0].notes.length) {
          noteReceiptHolds.delete(i);
          noteHold.arrived = true;
          await noteHold.ready;
        }
        return reply(receipt);
      }
      if (url.pathname.endsWith('/app_snapshots')) {
        const id = url.searchParams.get('id')?.replace(/^eq\./, '');
        if (request.method() === 'GET') {
          // Membership discovery can return the same canonical event as the
          // direct ID read. Hold both paths so a peer refresh cannot reach the
          // screen before this test deliberately releases the pending update.
          const includesCanonical = id === sharedId || url.searchParams.has('snapshot_kind');
          const canonicalHold = includesCanonical && canonicalReadHolds.get(i);
          if (canonicalHold) {
            canonicalHold.arrived = true;
            await canonicalHold.ready;
          }
          const readable=canReadCanonical(i);
          const rows = url.searchParams.has('snapshot_kind') ? [...(readable?[canonical]:[]),...(sibling && i===0 ? [sibling] : [])]
            : id === sharedId ? (readable?[canonical]:[]) : sibling && id === sibling.id && i===0 ? [sibling]
            : id === personal[i].id ? [personal[i]] : [];
          const fields = (url.searchParams.get('select') || 'id,state,updated_at').split(',');
          const responseRows = rows.map(row => Object.fromEntries(fields.map(field => [field, structuredClone(row[field])])));
          const hold = url.searchParams.has('snapshot_kind') && membershipReadHolds.get(i);
          if(hold && !hold.arrived) {
            hold.arrived = true;
            await hold.ready;
            membershipReadHolds.delete(i);
          }
          return reply(responseRows);
        }
        const body = request.postDataJSON();
        if (id && id !== personal[i].id) return reply({message: 'Wrong workspace'}, 403);
        if (workspaceFailures.has(i)) return reply({message:'Synthetic personal workspace receipt failure'},workspaceFailures.get(i));
        const expected = url.searchParams.get('updated_at')?.replace(/^eq\./, '');
        if (expected && expected !== personal[i].updated_at) return reply([]);
        personal[i].state = structuredClone(body.state); personal[i].updated_at = body.updated_at || stamp();
        return reply([{updated_at: personal[i].updated_at}]);
      }
      if (request.method() === 'GET') return reply([]);
      unexpectedWrites.push({client: i, path: url.pathname});
      return reply({message: 'Unimplemented write'}, 501);
    });
    await context.addInitScript(({user, initial, spaceId, key, i, seedPending, seedLink, appOrigin}) => {
      if(location.origin !== appOrigin) return;
      if (localStorage.getItem('two-client-seeded')) return;
      localStorage.setItem('two-client-seeded', '1');
      localStorage.setItem('settle-friends-account-session', JSON.stringify({access_token: `fixture-token-${i}`,
        refresh_token: `fixture-refresh-${i}`, expires_at: Math.floor(Date.now()/1000)+3600, user}));
      localStorage.setItem('settle-friends-cloud-space', spaceId);
      localStorage.setItem(`settle-friends-cloud-key:${spaceId}`, key);
      localStorage.setItem(`settle-friends-state:${spaceId}`, JSON.stringify(initial));
      if(seedPending) localStorage.setItem(`settle-friends-pending-sync:${spaceId}`,JSON.stringify(initial));
      if(seedLink) localStorage.setItem('settle-friends-pending-account-links',JSON.stringify([seedLink]));
      localStorage.setItem(`settle-friends-current-participant:account:${user.id}`, `account-${user.id}`);
      localStorage.setItem(`settle-friends-local-profile:account:${user.id}`, JSON.stringify({participantId: `account-${user.id}`,
        displayName: user.user_metadata.full_name, username: user.user_metadata.username, avatarPreset: 'avatar-1',
        authProvider: 'google', authSubject: user.id, email: user.email}));
      sessionStorage.setItem('settle-friends-skip-next-splash', '1');
    }, {user, initial: personal[i].state, spaceId: personal[i].id, key, i,appOrigin:new URL(baseURL).origin,seedPending:Boolean(sibling)&&i===0,
      seedLink:withInterruptedLink&&i===0?{ownerUserId:ids[0],eventId,sourceParticipantId:'guest-existing-person',
        targetParticipantId:`account-${ids[1]}`,linkedAt:'2026-08-01T00:00:00.000Z'}:null});
    const page = await context.newPage(); pages.push(page);
    if(withAccountLink) page.on('console',message=>{
      if(/account-link|sync\]|save failed/i.test(message.text())) linkLogs.push({client:i,type:message.type(),message:message.text().slice(0,600)});
    });
    await page.goto('/');
    await expect(page.locator('[data-screen-kind="home"]')).toBeVisible();
    if(i===joiningClient) {
      await expect(page.locator(`[data-action="open-event"][data-event-id="${eventId}"]`)).toHaveCount(0);
      continue;
    }
    await expect(page.locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first()).toBeVisible();
    await page.screenshot({path: testInfo.outputPath(`startup-${i}.png`)});
    await page.locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first().click();
    await expect(page.locator('[data-action="open-event-notes"]')).toBeVisible();
  }
  return {pages, contexts, canonical, personal, writes, requests, errors, unexpectedWrites, linkLogs, inviteRequests, rejectedSharedWrites,
    activityRequests, activityInbox,
    reloadClient(i, options) { return errorRecorders[i].withDocumentReload(pages[i],()=>pages[i].reload(options)); },
    holdNextCanonicalRead(i) {
      let release; const ready = new Promise(resolve => { release = resolve; });
      const hold = { arrived: false, ready, release: () => { canonicalReadHolds.delete(i); release(); } };
      canonicalReadHolds.set(i, hold); return hold;
    },
    holdNextSecondary(i,table) {
      let release; const ready=new Promise(resolve=>{release=resolve;});
      const hold={arrived:false,ready,release};secondaryHolds.set(`${i}:${table}`,hold);return hold;
    },
    enableActivityInbox() {activityInbox.enabled=true;},
    failActivity(i,value) {if(value)activityFailures.add(i);else activityFailures.delete(i);},
    holdNextPaidReceipt(i) {
      let release; const ready = new Promise(resolve => {release = resolve;});
      const hold = {arrived:false,ready,release}; transferReceiptHolds.set(i,hold); return hold;
    },
    restartBeforeExpenseReceipt(i, matches) {
      let release; const ready = new Promise(resolve => { release = resolve; });
      const hold = {arrived:false,ready,release,matches}; expenseReceiptHolds.set(i,hold); return hold;
    },
    failSharedWrites(i,status) {if(status)sharedWriteFailures.set(i,status);else sharedWriteFailures.delete(i);},
    failInvites(i, fail) {if(fail)inviteFailures.add(i);else inviteFailures.delete(i);},
    holdNextInvite(i) {let release;const ready=new Promise(resolve=>{release=resolve;});
      const hold={arrived:false,ready,release};inviteHolds.set(i,hold);return hold;},
    get conflicts() { return conflicts; },
    holdNextNoteReceipt(i) {
      let release; const ready = new Promise(resolve => { release = resolve; });
      const hold = {arrived:false,ready,release}; noteReceiptHolds.set(i,hold); return hold;
    },
    get rejectedSiblingWrites() { return rejectedSiblingWrites; },
    holdNextAccountLinkWrite(i) {
      let release; const ready = new Promise(resolve=>{release=resolve;});
      const hold = {arrived:false,ready,release}; accountLinkWriteHolds.set(i,hold); return hold;
    },
    holdNextMembershipRead(i) {
      let release; const ready = new Promise(resolve=>{release=resolve;});
      const hold = {arrived:false,ready,release}; membershipReadHolds.set(i,hold); return hold;
    },
    collideNextWrites() {
      let release; const ready = new Promise(resolve => { release = resolve; });
      barrier = {arrivals:0, release, ready};
    },
    async offline(i, value) { if(value) blocked.add(i); else blocked.delete(i); await contexts[i].setOffline(value); },
    cloudUnavailable(i, value) { if (value) blocked.add(i); else blocked.delete(i); },
    failWorkspace(i, status) { if (status) workspaceFailures.set(i,status); else workspaceFailures.delete(i); },
    close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function newNote(page, title, body) {
  await page.locator('[data-action="new-event-note"]').click();
  await page.locator('[data-action="event-note-title"]').fill(title);
  await page.locator('[data-action="event-note-body"]').fill(body);
}

for (const leavingClient of [0, 1]) {
  for (const offline of [false, true]) {
    test(`self-leave on ${leavingClient ? 'iPhone' : 'Android'} survives ${offline ? 'an offline restart' : 'reload'} and reaches the other client`, async ({}, testInfo) => {
      const f = await fixture(testInfo, {withExpense:true, withAliases:true, managingClient:1-leavingClient, withSelfLeave:true});
      const member = f.pages[leavingClient], manager = f.pages[1-leavingClient];
      const actor = `account-${ids[leavingClient]}`;
      const pending = () => member.evaluate(space => localStorage.getItem(`settle-friends-pending-sync:${space}`), f.personal[leavingClient].id);
      const active = event => event?.participantIds.includes(actor) && !event.inactiveParticipantIds?.includes(actor);
      const originalExpenses = structuredClone(f.canonical.state.events[0].expenses);
      try {
        await member.locator('[data-action="open-event-settings"]').first().click();
        await member.locator('[data-settings-section="danger"]').click();
        await expect(member.locator('[data-action="delete-event"]')).toBeDisabled();
        await member.locator('[data-action="leave-event"]').click();
        const confirmation = member.locator('.important-action-dialog');
        await expect(confirmation).toHaveAttribute('data-important-action-kind', 'leave-event');
        await expect(confirmation.locator('#event-leave-name')).toHaveText('בדיקה מבודדת בשני מכשירים');
        await expect(confirmation.locator('#important-action-description')).toHaveText(
          'הגישה שלך לאירוע תוסר. השם שלך וההוצאות וההעברות הרשומות עליו יישארו באירוע. לחזרה תידרש הזמנה חדשה.'
        );
        await expect(confirmation.locator('[data-action="confirm-important-action"]')).toHaveText('עזוב את האירוע');
        await confirmation.locator('[data-action="cancel-important-action"]').click();
        expect(active(f.canonical.state.events[0])).toBe(true);
        if (offline) f.cloudUnavailable(leavingClient, true);
        await member.locator('[data-action="leave-event"]').click();
        await confirmation.locator('[data-action="confirm-important-action"]').click();
        await expect(member.locator('[data-screen-kind="home"]')).toBeVisible();
        await expect(member.locator(`[data-action="open-event"][data-event-id="${eventId}"]`)).toHaveCount(0);
        if (offline) {
          await expect.poll(pending).not.toBeNull();
          expect(active(f.canonical.state.events[0])).toBe(true);
          await f.reloadClient(leavingClient);
          await expect(member.locator('[data-screen-kind="home"]')).toBeVisible();
          await expect(member.locator(`[data-action="open-event"][data-event-id="${eventId}"]`)).toHaveCount(0);
          f.cloudUnavailable(leavingClient, false);
          await member.evaluate(() => window.dispatchEvent(new Event('online')));
        }
        await expect.poll(() => active(f.canonical.state.events[0]), {timeout:12000}).toBe(false);
        await expect.poll(pending, {timeout:12000}).toBeNull();
        expect(f.canonical.state.events[0].expenses).toEqual(originalExpenses);
        expect(f.canonical.state.events[0].activityLog.filter(entry => entry.kind === 'participant-left')).toHaveLength(1);
        await f.reloadClient(1-leavingClient);
        await manager.locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first().click();
        await expect.poll(() => storedEvent(manager, f.personal[1-leavingClient].id).then(active)).toBe(false);
        await f.reloadClient(leavingClient);
        await expect(member.locator('[data-screen-kind="home"]')).toBeVisible();
        await expect(member.locator(`[data-action="open-event"][data-event-id="${eventId}"]`)).toHaveCount(0);
        expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
      } finally { await f.close(); }
    });
  }
}

test('self-leave reports repeated rejected requests and a later retry commits once', async ({}, testInfo) => {
  const f = await fixture(testInfo, {withExpense:true, withSelfLeave:true});
  const member = f.pages[1], actor = `account-${ids[1]}`;
  const original = structuredClone(f.canonical.state);
  try {
    f.failSharedWrites(1,403);
    for (let attempt=0;attempt<3;attempt++) {
      await member.locator('[data-action="open-event-settings"]').first().click();
      await member.locator('[data-settings-section="danger"]').click();
      await member.locator('[data-action="leave-event"]').click();
      await member.locator('.important-action-dialog [data-action="confirm-important-action"]').click();
      await expect(member.getByText('לא הצלחנו להשלים את העזיבה. לא בוצע שינוי ואפשר לנסות שוב.',{exact:true})).toBeVisible();
      expect(f.canonical.state).toEqual(original);
      await expect.poll(()=>storedEvent(member,f.personal[1].id).then(event=>
        event.participantIds.includes(actor)&&!event.inactiveParticipantIds?.includes(actor))).toBe(true);
    }
    f.failSharedWrites(1,null);
    await member.locator('[data-action="open-event-settings"]').first().click();
    await member.locator('[data-settings-section="danger"]').click();
    await member.locator('[data-action="leave-event"]').click();
    await member.locator('.important-action-dialog [data-action="confirm-important-action"]').click();
    await expect.poll(()=>f.canonical.state.events[0].inactiveParticipantIds?.includes(actor)).toBe(true);
    expect(f.canonical.state.events[0].activityLog.filter(entry=>entry.kind==='participant-left')).toHaveLength(1);
    await f.reloadClient(1);
    await expect(member.locator(`[data-action="open-event"][data-event-id="${eventId}"]`)).toHaveCount(0);
    expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
  } finally {await f.close();}
});

for(const manager of [0,1]) {
  test(`paid event deletion on ${manager?'iPhone':'Android'} reaches an offline peer and clears its stale outbox`,async({},testInfo)=>{
    const f=await fixture(testInfo,{withExpense:true,withPaidInstallments:true,paidEventOpen:true,managingClient:manager});
    const owner=f.pages[manager],peer=f.pages[1-manager],peerIndex=1-manager;
    try {
      await peer.locator('[data-action="open-event-notes"]').click();
      await f.offline(peerIndex,true);
      await newNote(peer,'הערה לפני המחיקה','שינוי שהמתין בלי רשת');await saveNote(peer);
      await expect.poll(()=>peer.evaluate(space=>localStorage.getItem(`settle-friends-pending-sync:${space}`),f.personal[peerIndex].id)).not.toBeNull();
      await owner.locator('[data-action="open-event-settings"]').first().click();
      await owner.locator('[data-settings-section="danger"]').click();
      await owner.locator('[data-action="delete-event"]').click();
      await owner.locator('.important-action-dialog [data-action="confirm-important-action"]').click();
      await expect.poll(()=>f.canonical.state.events.length).toBe(0);
      expect(f.canonical.state.participants).toEqual([]);
      await expect(owner.locator('[data-screen-kind="home"]')).toBeVisible();
      await f.offline(peerIndex,false);
      await expect.poll(()=>peer.evaluate(space=>localStorage.getItem(`settle-friends-pending-sync:${space}`),f.personal[peerIndex].id),{timeout:12000}).toBeNull();
      for(const i of [manager,peerIndex]) {
        const page=f.pages[i];
        await expect.poll(()=>page.evaluate(space=>JSON.parse(localStorage.getItem(`settle-friends-state:${space}`))?.events?.some(event=>event.id==='two-client-event'),f.personal[i].id)).toBe(false);
        expect(f.personal[i].state.events.some(event=>event.id===eventId)).toBe(false);
        expect(f.personal[i].state.deletedEvents.some(event=>event.id===eventId)).toBe(true);
        await f.reloadClient(i);
        await expect(page.locator(`[data-action="open-event"][data-event-id="${eventId}"]`)).toHaveCount(0);
      }
      expect(f.writes.at(-1).deletedEvents.some(event=>event.id===eventId)).toBe(true);
      expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
    } finally {await f.close();}
  });

  test(`participant alias on ${manager?'iPhone':'Android'} survives the other user's offline note`,async({},testInfo)=>{
    const f=await fixture(testInfo,{withAliases:true,managingClient:manager});
    const owner=f.pages[manager],peer=f.pages[1-manager],peerIndex=1-manager,participantId=`account-${ids[peerIndex]}`;
    const alias='כינוי חדש שנשמר';
    owner.setDefaultTimeout(15000);
    try {
      await peer.locator('[data-action="open-event-notes"]').click();
      await f.offline(peerIndex,true);
      await newNote(peer,'הערה בלי רשת','התוכן של המשתמש השני');await saveNote(peer);
      await expect.poll(()=>peer.evaluate(space=>localStorage.getItem(`settle-friends-pending-sync:${space}`),f.personal[peerIndex].id)).not.toBeNull();
      await owner.locator('[data-action="open-event-participants"]').click();
      await owner.locator('[data-action="review-duplicate-participants"]').first().click();
      await owner.locator('[data-action="keep-duplicate-participants"]').click();
      // Resolving the pair opens the alias section and focuses its first field.
      const input=owner.locator(`[data-action="participant-alias"][data-participant-id="${participantId}"]`);
      await input.fill(alias);
      await owner.locator(`[data-action="save-participant-alias"][data-participant-id="${participantId}"]`).click();
      await expect.poll(()=>f.canonical.state.events[0].participantAliases[participantId]).toBe(alias);
      await f.offline(peerIndex,false);
      await expect.poll(()=>peer.evaluate(space=>localStorage.getItem(`settle-friends-pending-sync:${space}`),f.personal[peerIndex].id),{timeout:12000}).toBeNull();
      expect(f.canonical.state.events[0].notes.some(note=>note.title==='הערה בלי רשת')).toBe(true);
      expect(f.canonical.state.events[0].participantAliases[participantId]).toBe(alias);
      await expect(input).toHaveValue(alias);
      for(const i of [manager,peerIndex]) {
        await expect.poll(()=>f.pages[i].evaluate(({space,id})=>JSON.parse(localStorage.getItem(`settle-friends-state:${space}`))?.events?.[0]?.participantAliases?.[id],
          {space:f.personal[i].id,id:participantId})).toBe(alias);
      }
      expect(f.writes.filter(write=>write.client===peerIndex).at(-1).event.participantAliases[participantId]).toBe(alias);
      expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
    } finally {await f.close();}
  });
}
const saveNote = page => page.locator('[data-action="save-event-note"]').click();
const noteCard = (page, id) => page.locator(`.event-note-open[data-note-id="${id}"]`);

async function newExpense(page, name, amount) {
  await page.locator(`[data-action="show-expense-form"][data-event-id="${eventId}"]`).first().click();
  await page.locator('[data-action="expense-total"]').fill(amount);
  await page.locator('[data-action="expense-step-next"]').click();
  await page.locator('[data-action="expense-name"]').fill(name);
  for (let step = 0; step < 3; step++) await page.locator('[data-action="expense-step-next"]').click();
  await page.locator('[data-action="save-expense"]').click();
  try {
    await expect(page.locator('.expense-row').filter({hasText:name})).toHaveCount(1);
  } catch(error) {
    await test.info().attach('expense-save-failure', {body:await page.screenshot(),contentType:'image/png'});
    await test.info().attach('expense-save-state', {body:JSON.stringify(await page.evaluate(()=>{
      const spaceId=localStorage.getItem('settle-friends-cloud-space');
      return {screen:document.querySelector('#app')?.dataset.screen,
        error:document.querySelector('#expense-form-error')?.textContent,
        expenses:JSON.parse(localStorage.getItem(`settle-friends-state:${spaceId}`)||'{}').events?.[0]?.expenses,
        hasPending:Boolean(localStorage.getItem(`settle-friends-pending-sync:${spaceId}`))};
    })),contentType:'application/json'});
    throw error;
  }
}

test('an older account refresh cannot roll back a recently received peer expense', async ({}, testInfo) => {
  const f = await fixture(testInfo);
  const [sending, receiving] = f.pages;
  const name = 'הוצאה שנוספה בזמן רענון ישן';
  const row = receiving.locator('.expense-row').filter({ hasText: name });
  const isSnapshot = response => {
    const url = new URL(response.url());
    return url.pathname.endsWith('/app_snapshots') && response.request().method() === 'GET';
  };
  let held;
  try {
    await receiving.waitForLoadState('networkidle');
    await expect(row).toHaveCount(0);
    const recipientWrites = f.writes.filter(write => write.client === 1).length;
    const originalVersion = f.canonical.updated_at;
    held = f.holdNextMembershipRead(1);
    await receiving.evaluate(() => window.dispatchEvent(new Event('settle-friends:native-resume')));
    await expect.poll(() => held.arrived).toBe(true);

    await newExpense(sending, name, '29');
    const [expense] = f.canonical.state.events[0].expenses;
    expect(expense).toMatchObject({ name, total: 2900 });
    expect(f.writes.some(write => write.client === 0 && write.event.expenses.some(item => item.id === expense.id))).toBe(true);
    await expect(row).toHaveCount(1);

    const staleResponse = receiving.waitForResponse(response => isSnapshot(response) && new URL(response.url()).searchParams.has('snapshot_kind'));
    held.release();
    const staleRows = await (await staleResponse).json();
    expect(staleRows.find(snapshot => snapshot.id === sharedId)?.updated_at).toBe(originalVersion);
    // Let the account refresh finish, then observe another direct version poll.
    await receiving.waitForResponse(response => isSnapshot(response) && new URL(response.url()).searchParams.get('id') === `eq.${sharedId}`);
    expect(await row.count()).toBe(1);
    expect((await storedEvent(receiving, f.personal[1].id)).expenses).toEqual([expense]);
    expect(f.writes.filter(write => write.client === 1)).toHaveLength(recipientWrites);
  } finally {
    held?.release();
    await f.close();
  }
});

test('home clears a rejected save whose expense is already confirmed in both snapshots', async ({}, testInfo) => {
  const f = await fixture(testInfo);
  const [sender, peer] = f.pages;
  const name = 'הוצאה שכבר נשמרה בשני העותקים';
  try {
    await newExpense(sender, name, '29');
    await expect(peer.locator('.expense-row').filter({ hasText: name })).toHaveCount(1);
    await expect.poll(() => f.personal[0].state.events[0].expenses.map(expense => expense.name)).toEqual([name]);
    const workspaceId = f.personal[0].id;
    const pendingKey = `settle-friends-pending-sync:${workspaceId}`;
    await expect.poll(() => sender.evaluate(key => localStorage.getItem(key), pendingKey)).toBeNull();
    await sender.locator('[data-nav-destination="home"]').click();
    await expect(sender.locator('[data-screen-kind="home"]')).toBeVisible();
    await sender.waitForLoadState('networkidle');

    // Simulate an old denial whose exact payload reached both snapshots later.
    const saved = structuredClone(f.personal[0].state);
    f.canonical.state = buildSharedEventState(saved, eventId);
    f.canonical.updated_at = new Date(Date.parse(f.canonical.updated_at) + 1).toISOString();
    const writesBefore = f.requests.filter(request => request.path.endsWith('/update_shared_event_snapshot')).length;
    await sender.evaluate(({ saved, workspaceId, pendingKey, eventId, userId }) => {
      const revision = 'rejected-but-confirmed';
      localStorage.setItem(pendingKey, JSON.stringify({ ...saved, __pendingSync: {
        version: 1, revision, selection: { eventIds: [eventId], deletedEventIds: [] }
      } }));
      localStorage.setItem(`settle-friends-pending-sync-failure:${workspaceId}`, JSON.stringify({ version: 1, revision, blocked: {
        version: 1, accountUserId: userId, blockAll: false, failureKind: 'permission',
        deferredFailures: [{ kind: 'event', id: eventId, status: 403, code: '' }]
      } }));
      window.dispatchEvent(new StorageEvent('storage', { key: pendingKey, storageArea: localStorage }));
    }, { saved, workspaceId, pendingKey, eventId, userId: ids[0] });
    const warning = sender.locator('[data-sync-account-summary]');
    await expect(warning).toBeVisible();
    await sender.evaluate(() => window.dispatchEvent(new Event('settle-friends:native-resume')));
    await expect(warning).toBeHidden();
    expect(await sender.evaluate(key => localStorage.getItem(key), pendingKey)).toBeNull();
    expect(f.requests.filter(request => request.path.endsWith('/update_shared_event_snapshot'))).toHaveLength(writesBefore);
    expect(f.canonical.state.events[0].expenses.map(expense => expense.name)).toEqual([name]);
  } finally {
    await f.close();
  }
});

test('a queued new expense survives a denied retry, restart and stale peer refresh until one server acknowledgement', async ({}, testInfo) => {
  const f = await fixture(testInfo);
  const [sender, peer] = f.pages;
  const name = 'הוצאה ממתינה אחרי דחייה';
  const peerRow = peer.locator('.expense-row').filter({ hasText: name });
  const pending = () => sender.evaluate(spaceId => {
    const raw = localStorage.getItem(`settle-friends-pending-sync:${spaceId}`);
    return raw ? JSON.parse(raw) : null;
  }, f.personal[0].id);
  const sharedWrite = response => new URL(response.url()).pathname.endsWith('/update_shared_event_snapshot') &&
    response.request().method() === 'POST';
  let stale;
  try {
    f.cloudUnavailable(0, true);
    await sender.locator(`[data-action="show-expense-form"][data-event-id="${eventId}"]`).first().click();
    await sender.locator('[data-action="expense-total"]').fill('29');
    await sender.locator('[data-action="expense-step-next"]').click();
    await sender.locator('[data-action="expense-name"]').fill(name);
    for (let step = 0; step < 3; step++) await sender.locator('[data-action="expense-step-next"]').click();
    await sender.locator('[data-action="save-expense"]').click();
    await expect.poll(pending).not.toBeNull();
    const queued = (await pending()).events.find(event => event.id === eventId).expenses.filter(expense => expense.name === name);
    expect(queued).toHaveLength(1);
    const expense = queued[0];
    expect((await pending()).events.find(event => event.id === eventId).expenses).toEqual([expense]);
    expect(expense.total).toBe(2900);
    expect(expense.sharedByParticipantIds).toEqual(expect.arrayContaining(f.canonical.state.events[0].participantIds));
    expect(f.canonical.state.events[0].expenses).toHaveLength(0);
    await expect(peerRow).toHaveCount(0);

    // The first save was accepted into the durable outbox. Its later cloud
    // retry receives a real 403 from the synthetic RPC, without bypassing it.
    f.failSharedWrites(0, 403);
    const denial = sender.waitForResponse(response => sharedWrite(response) && response.status() === 403);
    f.cloudUnavailable(0, false);
    await sender.evaluate(() => window.dispatchEvent(new Event('online')));
    const deniedResponse = await denial;
    expect((await deniedResponse.json()).code).toBe('42501');
    const deniedBody = deniedResponse.request().postDataJSON();
    expect(deniedBody.p_snapshot_id).toBe(sharedId);
    expect(deniedBody.p_state.events[0].expenses).toEqual([expense]);
    expect((await pending()).events.find(event => event.id === eventId).expenses).toEqual([expense]);
    expect(f.canonical.state.events[0].expenses).toHaveLength(0);
    await expect(peerRow).toHaveCount(0);

    await sender.locator('[data-nav-destination="home"]').click();
    const warning = sender.locator('[data-sync-account-summary]');
    await expect(warning.locator('.sync-pending-heading')).toHaveText('השמירה לא הושלמה');
    await f.reloadClient(0);
    await expect(sender.locator('[data-screen-kind="home"]')).toBeVisible();
    await expect(sender.locator('[data-sync-account-summary] .sync-pending-heading')).toHaveText('השמירה לא הושלמה');
    expect((await pending()).events.find(event => event.id === eventId).expenses).toEqual([expense]);

    await peer.waitForLoadState('networkidle');
    const oldVersion = f.canonical.updated_at;
    const peerWrites = f.writes.filter(write => write.client === 1).length;
    stale = f.holdNextMembershipRead(1);
    await peer.evaluate(() => window.dispatchEvent(new Event('settle-friends:native-resume')));
    await expect.poll(() => stale.arrived).toBe(true);

    f.failSharedWrites(0, null);
    const acknowledgement = sender.waitForResponse(response => sharedWrite(response) && response.status() === 200);
    await sender.locator('[data-sync-account-summary] [data-sync-pending-notice] > summary').click();
    await expect(sender.locator('[data-sync-account-summary] [data-sync-retry]')).toBeVisible();
    await sender.locator('[data-sync-account-summary] [data-sync-retry]').click();
    const acceptedResponse = await acknowledgement;
    const receipt = await acceptedResponse.json();
    expect(receipt.status).toBe('updated');
    expect(receipt.updatedAt).toBe(f.canonical.updated_at);
    const acceptedBody = acceptedResponse.request().postDataJSON();
    expect(acceptedBody.p_snapshot_id).toBe(sharedId);
    expect(acceptedBody.p_state.events[0].expenses).toEqual([expense]);
    await expect.poll(pending).toBeNull();
    await expect(sender.locator('[data-sync-account-summary]')).toBeHidden();
    await expect.poll(() => f.personal[0].state.events[0].expenses)
      .toEqual([expense]);
    expect(f.canonical.state.events[0].expenses).toEqual([expense]);
    expect(f.writes.filter(write => write.client === 0 && write.event.expenses.some(item => item.id === expense.id)))
      .toHaveLength(1);
    await expect(peerRow).toHaveCount(1);

    const staleResponse = peer.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname.endsWith('/app_snapshots') && response.request().method() === 'GET' &&
        url.searchParams.has('snapshot_kind');
    });
    stale.release();
    const staleRows = await (await staleResponse).json();
    expect(staleRows.find(snapshot => snapshot.id === sharedId)?.updated_at).toBe(oldVersion);
    await peer.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname.endsWith('/app_snapshots') && response.request().method() === 'GET' &&
        url.searchParams.get('id') === `eq.${sharedId}`;
    });
    await expect(peerRow).toHaveCount(1);
    expect((await storedEvent(peer, f.personal[1].id)).expenses).toEqual([expense]);
    expect(f.canonical.state.events[0].expenses).toEqual([expense]);
    expect(f.personal[0].state.events[0].expenses).toEqual([expense]);
    expect(f.writes.filter(write => write.client === 1)).toHaveLength(peerWrites);
    expect(f.errors).toEqual([]);
    expect(f.unexpectedWrites).toEqual([]);
  } finally {
    f.failSharedWrites(0, null);
    f.cloudUnavailable(0, false);
    stale?.release();
    await f.close();
  }
});

for (const sender of [0,1]) {
  for (const failure of ['delivery','offline-save']) {
    test(`notification survives ${failure} and sender ${sender} restart before reaching the other account once`, async ({},testInfo)=>{
      const f=await fixture(testInfo), sending=f.pages[sender], receiving=f.pages[1-sender];
      const pending=()=>sending.evaluate(()=>JSON.parse(localStorage.getItem('settle-friends-pending-event-notifications')||'[]'));
      try {
        f.enableActivityInbox(); f.failActivity(sender,true);
        if(failure==='offline-save')f.cloudUnavailable(sender,true);
        await newExpense(sending,`הוצאה להתראה ${sender}`, '29');
        await expect.poll(pending).toHaveLength(1);
        if(failure==='delivery') {
          await expect.poll(()=>f.activityRequests.length).toBeGreaterThan(0);
          expect(f.canonical.state.events[0].expenses).toHaveLength(1);
        } else {
          expect(f.canonical.state.events[0].expenses).toHaveLength(0);
          expect(f.activityRequests).toHaveLength(0);
        }
        // Keep the notification pending across restart, while allowing
        // unrelated snapshot reads to finish before navigation in WebKit.
        await sending.waitForLoadState('networkidle');
        await expect.poll(pending).toHaveLength(1);
        await f.reloadClient(sender);
        await expect(sending.locator('#app .screen')).toBeVisible();
        await expect.poll(pending).toHaveLength(1);
        f.cloudUnavailable(sender,false); f.failActivity(sender,false);
        await sending.evaluate(()=>window.dispatchEvent(new Event('online')));
        await expect.poll(pending,{timeout:15000}).toHaveLength(0);
        expect(f.canonical.state.events[0].expenses).toHaveLength(1);
        const expense=f.canonical.state.events[0].expenses[0];
        expect([...f.activityInbox.values()]).toHaveLength(1);
        expect(f.activityRequests.filter(item=>item.accepted)).toHaveLength(1);
        expect(f.activityRequests.at(-1).body.activityId).toBe(expense.id);
        expect(f.activityRequests.at(-1).client).toBe(sender);
        await receiving.locator('[data-nav-destination="notifications"]').click();
        await expect(receiving.locator('.notification-inbox-item')).toHaveCount(1,{timeout:16000});
        await expect(receiving.locator('.notification-inbox-item')).toContainText('הוצאה חדשה באירוע');
        expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
      } finally {await f.close();}
    });
  }
}

test('notification navigation survives a peer expense refresh during the recipient press', async ({}, testInfo) => {
  const f = await fixture(testInfo), [sending, receiving] = f.pages;
  const name = 'הוצאה בזמן לחיצה על התראות';
  const hold = f.holdNextCanonicalRead(1);
  try {
    f.enableActivityInbox();
    await newExpense(sending, name, '29');
    const expense = f.canonical.state.events[0].expenses[0];
    expect(expense.name).toBe(name);
    await expect.poll(() => f.activityInbox.size).toBe(1);
    await receiving.evaluate(() => window.dispatchEvent(new Event('settle-friends:native-resume')));
    await expect.poll(() => hold.arrived).toBe(true);
    await expect(receiving.locator('.expense-row').filter({ hasText: name })).toHaveCount(0);
    const nav = receiving.locator('[data-nav-destination="notifications"]');
    const box = await nav.boundingBox();
    expect(box).not.toBeNull();
    // CI WebKit lost the click while this node was detached by a peer refresh.
    await receiving.evaluate(() => {
      const app = document.querySelector('#app');
      const nav = app.querySelector('[data-nav-destination="notifications"]');
      window.__qaNavRemovalCount = 0;
      window.__qaNavRemovalObserver = new MutationObserver(records => {
        for (const record of records) for (const node of record.removedNodes) {
          if (node === nav || node.contains?.(nav)) window.__qaNavRemovalCount++;
        }
      });
      window.__qaNavRemovalObserver.observe(nav.closest('.screen'), { childList: true, subtree: true });
    });
    await receiving.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await receiving.mouse.down();
    await receiving.evaluate(() => document.dispatchEvent(new CustomEvent('settle-friends:notice', {
      detail: { message: 'עדכון מסך בזמן לחיצה' }
    })));
    hold.release();
    await expect(receiving.locator('.expense-row').filter({ hasText: name })).toHaveCount(1);
    const removedDuringPress = await receiving.evaluate(() => {
      window.__qaNavRemovalObserver.disconnect();
      return window.__qaNavRemovalCount;
    });
    expect(removedDuringPress).toBe(0);
    await receiving.mouse.up();
    await expect(receiving.locator('[data-screen-kind="notifications"]')).toBeVisible();
    await expect(receiving.locator('.notification-inbox-item')).toHaveCount(1, { timeout: 16000 });
    await expect(receiving.locator('.notification-inbox-item')).toContainText('הוצאה חדשה באירוע');
    expect(f.activityRequests.filter(item => item.accepted)).toHaveLength(1);
    expect(f.activityRequests.at(-1).body.activityId).toBe(expense.id);
    expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
  } finally { hold.release(); await f.close(); }
});
for (const recipient of [0,1]) for (const table of ['friendships','notification_inbox']) {
  test(`a held ${table} read does not delay financial changes on recipient ${recipient}`, async ({},testInfo)=>{
    const f=await fixture(testInfo), receiving=f.pages[recipient],sending=f.pages[1-recipient];
    let hold;
    try {
      await receiving.locator('[data-nav-destination="home"]').click();
      await expect(receiving.locator('[data-screen-kind="home"]')).toBeVisible();
      hold=f.holdNextSecondary(recipient,table);
      await receiving.evaluate(()=>window.dispatchEvent(new Event('settle-friends:native-resume')));
      await expect.poll(()=>hold.arrived).toBe(true);
      await newExpense(sending,`הוצאה ללא המתנה ${recipient}`, '37');
      const expense=f.canonical.state.events[0].expenses[0];
      const started=performance.now();
      await receiving.evaluate(()=>window.dispatchEvent(new Event('settle-friends:native-resume')));
      await expect.poll(async()=> (await storedEvent(receiving,f.personal[recipient].id))?.expenses?.some(item=>item.id===expense.id),
        {timeout:2500,intervals:[50,100]}).toBe(true);
      const refreshedMs=Math.round(performance.now()-started);
      await receiving.locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first().click();
      await expect(receiving.locator('.expense-row').filter({hasText:`הוצאה ללא המתנה ${recipient}`})).toHaveCount(1);
      // The held secondary read is still outstanding at the financial/UI ACK.
      expect(f.canonical.state.events[0].expenses).toHaveLength(1);
      expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
      console.log(JSON.stringify({kind:'two-browser-independent-financial-refresh',recipient,held:table,refreshedMs,
        scope:'synthetic backend and lifecycle signal; actual financial wire write, stored receipt and visible expense'}));
    } finally {hold?.release();await f.close();}
  });
}

async function storedEvent(page, spaceId) {
  return page.evaluate(({spaceId,eventId}) => JSON.parse(localStorage.getItem(`settle-friends-state:${spaceId}`))?.events?.find(event => event.id === eventId), {spaceId,eventId});
}

test('live expense changes preserve close confirmation focus through payment and final closure', async ({},testInfo)=>{
  const f=await fixture(testInfo,{withExpense:true}),[a,b]=f.pages;
  try {
    await a.locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
    await a.locator('[data-action="close-event"]').first().click();
    const confirm=a.locator('[data-action="confirm-close-event"]');
    // The approved large-text dialog opens on its readable heading. Then
    // preserve a user's explicit move to the confirm button through live updates.
    await expect(a.locator('#settlement-close-confirmation-title')).toBeFocused();
    await confirm.focus();
    await expect(confirm).toBeFocused();
    await newExpense(b,'מונית שנוספה לפני סגירה','20');
    await expect.poll(()=>storedEvent(a,f.personal[0].id).then(event=>event.expenses.length)).toBe(2);
    await expect(a.locator('.settlement-close-confirmation')).toContainText('50.00');
    await expect(confirm).toBeFocused();
    expect(await a.locator('.product-app-nav [data-action="home"]').first().evaluate(el=>Boolean(el.closest('[inert]')))).toBe(true);
    await a.screenshot({path:testInfo.outputPath('live-close-confirmation.png')});
    await confirm.click();
    await expect.poll(()=>storedEvent(b,f.personal[1].id).then(event=>event.locked)).toBe(true);
    await expect(a.locator('[data-app-dialog-inert], [data-app-dialog-inert-container]')).toHaveCount(0);
    await b.locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
    const payment=b.locator('.settlement-transfer-board [data-action="mark-paid"]');
    await expect(payment).toHaveCount(1);
    await payment.click();
    await expect(a.locator('.settlement-transfer-board [data-action="mark-pending"]')).toHaveCount(1);
    await expect(b.locator('.settlement-celebration-dialog')).toBeVisible();
    await b.locator('[data-action="dismiss-settlement-celebration"]').click();
    await expect(b.locator('.settlement-celebration-dialog')).toHaveCount(0);
    expect(f.canonical.state.events[0].expenses).toHaveLength(2);
    expect(f.canonical.state.events[0].transfers[0]).toMatchObject({amount:5000,status:'paid'});
    for(const page of f.pages){
      await expect(page.getByText(/נשמר במכשיר|ממתין לסנכרון/)).toHaveCount(0);
      await expect(page.locator('[data-app-dialog-inert], [data-app-dialog-inert-container]')).toHaveCount(0);
    }
    expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
  }finally{await f.close();}
});

for (const actor of [0,1]) test(`reopen payment reset on ${actor ? 'iPhone' : 'Android'} survives an offline peer and refreshed settlement`,async({},testInfo)=>{
  const f=await fixture(testInfo,{withExpense:true,withPaidInstallments:true,managingClient:actor});
  const manager=f.pages[actor],peer=f.pages[1-actor];
  try {
    for(const page of f.pages)await page.locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
    await expect(peer.locator('.settlement-transfer-board [data-action="mark-pending"]')).toHaveCount(2);
    await f.offline(1-actor,true);
    await manager.locator('[data-action="reopen-event"]').first().click();
    await manager.locator('[data-action="select-reopen-payment-mode"][data-payment-mode="reset"]').click();
    await manager.locator('[data-action="confirm-important-action"]').click();
    await expect.poll(()=>manager.evaluate(spaceId=>localStorage.getItem(`settle-friends-pending-sync:${spaceId}`),f.personal[actor].id)).toBeNull();
    await expect.poll(()=>f.canonical.state.events[0].locked).toBe(false);
    await f.offline(1-actor,false);
    await expect.poll(()=>storedEvent(peer,f.personal[1-actor].id).then(event=>event.locked)).toBe(false);
    await expect.poll(()=>storedEvent(peer,f.personal[1-actor].id).then(event=>event.transfers.filter(t=>t.status==='paid').length)).toBe(0);
    await manager.locator('[data-action="close-event"]').first().click();
    await manager.locator('[data-action="confirm-close-event"]').click();
    for(const page of f.pages) {
      await expect(page.locator('.settlement-transfer-board [data-action="mark-paid"]')).toHaveCount(1);
      await expect(page.locator('.settlement-transfer-board [data-action="mark-pending"]')).toHaveCount(0);
    }
    const final=f.canonical.state.events[0];
    expect(final.transfers.map(t=>({amount:t.amount,status:t.status}))).toEqual([{amount:6000,status:'pending'}]);
    expect(f.writes.filter(w=>w.client===actor).at(-1).event.transfers).toEqual(final.transfers);
    expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
  }catch(error){
    await testInfo.attach('reset-sync-state',{body:JSON.stringify({canonical:f.canonical,writes:f.writes,requests:f.requests,peer:await storedEvent(peer,f.personal[1-actor].id),environment:await peer.evaluate(()=>({online:navigator.onLine,visibility:document.visibilityState})),errors:f.errors}),contentType:'application/json'});
    throw error;
  }finally{await f.close();}
});

for (const actor of [0, 1]) test(`late payment receipt preserves navigation for ${actor ? 'iPhone' : 'Android'} and reaches the peer`, async ({},testInfo) => {
  const f = await fixture(testInfo, {withExpense:true});
  const payer = f.pages[actor], peer = f.pages[1 - actor];
  try {
    for (const page of f.pages) await page.locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
    await f.pages[0].locator('[data-action="close-event"]').first().click();
    await f.pages[0].locator('[data-action="confirm-close-event"]').click();
    await expect(payer.locator('.settlement-transfer-board [data-action="mark-paid"]')).toHaveCount(1);
    const hold = f.holdNextPaidReceipt(actor);
    await payer.locator('.settlement-transfer-board [data-action="mark-paid"]').click();
    await expect.poll(() => hold.arrived).toBe(true);
    expect(f.canonical.state.events[0].transfers[0].status).toBe('paid');
    await payer.locator('.product-app-nav [data-action="home"]').first().click();
    await expect(payer.locator('[data-screen-kind="home"]')).toBeVisible();
    hold.release();
    // Acknowledgement is checked at the durable outbox, not with a fixed sleep.
    await expect.poll(() => payer.evaluate(spaceId => localStorage.getItem(`settle-friends-pending-sync:${spaceId}`), f.personal[actor].id)).toBeNull();
    await expect(peer.locator('.settlement-transfer-board [data-action="mark-pending"]')).toHaveCount(1);
    await expect(payer.locator('.settlement-celebration-dialog')).toHaveCount(0);
    await expect(payer.locator('[data-screen-kind="home"]')).toBeVisible();
    expect(f.writes.filter(write => write.client === actor).at(-1).event.transfers[0]).toMatchObject({amount:6000,status:'paid'});
    for (const page of f.pages) expect((await storedEvent(page,f.personal[f.pages.indexOf(page)].id)).transfers[0].status).toBe('paid');
    expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
  } finally {await f.close();}
});

test('live expense changes preserve an open settlement calculation', async ({},testInfo)=>{
  const f=await fixture(testInfo,{withExpense:true}),[a,b]=f.pages;
  try {
    await b.locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
    const transfer=b.locator('.transfer-row:has(.transfer-explanation)').first();
    const calculation=transfer.locator('.transfer-explanation');
    await transfer.focus();await transfer.press('Enter');
    await expect(calculation).toHaveAttribute('open','');
    await newExpense(a,'תוספת בזמן קריאת החישוב','40');
    await expect.poll(()=>storedEvent(b,f.personal[1].id).then(event=>event.expenses.length)).toBe(2);
    await expect(calculation).toHaveAttribute('open','');
    await expect(calculation.locator('.transfer-debt-summary')).toContainText('80.00');
    expect(f.canonical.state.events[0].expenses.map(expense=>expense.total).sort((x,y)=>x-y)).toEqual([4000,12000]);
    await expect(transfer).toHaveAttribute('aria-expanded','true');
    await expect(transfer).toBeFocused();
    await b.screenshot({path:testInfo.outputPath('live-settlement-calculation.png')});
    expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
  }finally{await f.close();}
});

for(const balanced of [false,true]) {
test(`members see available settlement actions ${balanced?'with a balanced account':'with an outstanding payment'}`,async({},testInfo)=>{
  const f=await fixture(testInfo,{withExpense:true}),[a,b]=f.pages;
  try {
    if(balanced)await newExpense(b,'איזון ההוצאות בין החברים','120');
    for(const page of f.pages)await page.locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
    await expect(b.locator('[data-action="close-event"]')).toHaveCount(0);
    await expect(b.locator('.settlement-hero')).toContainText('סגירת החשבון זמינה למנהל האירוע');
    const contrast=await b.locator('.settlement-manager-hint').evaluate(element=>{
      const rgb=value=>(value.match(/[\d.]+/g)||[]).map(Number);
      const style=getComputedStyle(element),foreground=rgb(style.color);
      let background=[255,255,255];
      for(let node=element;node;node=node.parentElement){
        const color=rgb(getComputedStyle(node).backgroundColor);
        if(color.length===3||color[3]===1){background=color;break;}
      }
      const alpha=(foreground[3]??1)*Number(style.opacity);
      const effective=foreground.slice(0,3).map((channel,i)=>channel*alpha+background[i]*(1-alpha));
      const luminance=color=>color.slice(0,3).map(channel=>{const s=channel/255;return s<=0.04045?s/12.92:((s+0.055)/1.055)**2.4;})
        .reduce((sum,channel,i)=>sum+channel*[0.2126,0.7152,0.0722][i],0);
      const light=luminance(effective),dark=luminance(background);
      return (Math.max(light,dark)+0.05)/(Math.min(light,dark)+0.05);
    });
    expect(contrast,'member guidance remains readable on its actual background').toBeGreaterThanOrEqual(4.5);
    await b.locator('.settlement-hero').scrollIntoViewIfNeeded();
    await b.screenshot({path:testInfo.outputPath('member-settlement-actions.png')});
    await a.locator('[data-action="close-event"]').first().click();
    if(!balanced)await a.locator('[data-action="confirm-close-event"]').click();
    await expect.poll(()=>storedEvent(b,f.personal[1].id).then(event=>event.locked)).toBe(true);
    await expect(b.locator('[data-action="reopen-event"]')).toHaveCount(0);
    await expect(a.locator('[data-action="reopen-event"]').first()).toBeVisible();
    if(!balanced){
      await b.locator('.settlement-transfer-board [data-action="mark-paid"]').click();
      await expect(b.locator('.settlement-celebration-dialog')).toBeVisible();
      await b.locator('[data-action="dismiss-settlement-celebration"]').click();
      await expect(a.locator('.settlement-transfer-board [data-action="mark-pending"]')).toHaveCount(1);
    }
    expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
  }finally{await f.close();}
});
}

test('peer closure and reopening preserve an unfinished expense without allowing a locked edit',async({},testInfo)=>{
  const f=await fixture(testInfo,{withExpense:true}),[a,b]=f.pages;
  try {
    await b.locator(`[data-action="show-expense-form"][data-event-id="${eventId}"]`).first().click();
    await b.locator('[data-action="expense-total"]').fill('31');
    await b.locator('[data-action="expense-step-next"]').click();
    const name=b.locator('[data-action="expense-name"]');
    await name.fill('טיוטה בזמן סגירה');
    await a.locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
    await a.locator('[data-action="close-event"]').first().click();
    await a.locator('[data-action="confirm-close-event"]').click();
    await expect.poll(()=>f.canonical.state.events[0].locked).toBe(true);
    await b.evaluate(()=>window.dispatchEvent(new Event('online')));
    await expect.poll(()=>storedEvent(b,f.personal[1].id).then(event=>event.locked)).toBe(true);
    await expect(b.locator('[data-action="expense-step-next"]')).toBeDisabled();
    await expect(b.locator('.expense-modal')).toContainText('האירוע נעול לעריכה');
    await expect(name).toHaveValue('טיוטה בזמן סגירה');
    expect(f.canonical.state.events[0].expenses).toHaveLength(1);
    await a.locator('[data-action="reopen-event"]').first().click();
    await a.locator('[data-action="confirm-important-action"]').click();
    await expect.poll(()=>f.canonical.state.events[0].locked).toBe(false);
    await b.evaluate(()=>window.dispatchEvent(new Event('online')));
    await expect.poll(()=>storedEvent(b,f.personal[1].id).then(event=>event.locked)).toBe(false);
    await expect(b.locator('[data-action="expense-step-next"]')).toBeEnabled();
    await expect(name).toHaveValue('טיוטה בזמן סגירה');
    for(let step=0;step<3;step++)await b.locator('[data-action="expense-step-next"]').click();
    await b.locator('[data-action="save-expense"]').click();
    await expect.poll(()=>f.canonical.state.events[0].expenses.length).toBe(2);
    expect(f.canonical.state.events[0].expenses.find(e=>e.name==='טיוטה בזמן סגירה')?.total).toBe(3100);
    expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
  }finally{await f.close();}
});

test('a foreground refresh preserves typed expense details and both users changes', async ({},testInfo)=>{
  const f=await fixture(testInfo),[a,b]=f.pages;
  try {
    await b.locator(`[data-action="show-expense-form"][data-event-id="${eventId}"]`).first().click();
    await b.locator('[data-action="expense-total"]').fill('31');
    await b.locator('[data-action="expense-step-next"]').click();
    const name=b.locator('[data-action="expense-name"]');
    await name.fill('הוצאה באמצע הקלדה');
    await name.evaluate(el=>el.setSelectionRange(4,9));
    await newExpense(a,'הוצאה מהמכשיר השני','49');
    await b.evaluate(()=>window.dispatchEvent(new Event('online')));
    await expect.poll(()=>storedEvent(b,f.personal[1].id).then(event=>event.expenses.length)).toBe(1);
    await expect(name).toHaveValue('הוצאה באמצע הקלדה');
    await expect(name).toBeFocused();
    expect(await name.evaluate(el=>[el.selectionStart,el.selectionEnd])).toEqual([4,9]);
    for(let step=0;step<3;step++)await b.locator('[data-action="expense-step-next"]').click();
    await b.locator('[data-action="save-expense"]').click();
    await expect(a.locator('.expense-row')).toHaveCount(2);
    await expect(b.locator('.expense-row')).toHaveCount(2);
    expect(f.canonical.state.events[0].expenses.map(e=>e.total).sort((x,y)=>x-y)).toEqual([3100,4900]);
    expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
  }finally{await f.close();}
});

for(const joiningClient of [0,1]) {
  test(`a new member joins from ${joiningClient?'iPhone':'Android'}, writes offline and remains visible after restart`,async({},testInfo)=>{
    const f=await fixture(testInfo,{joiningClient}),joiner=f.pages[joiningClient],host=f.pages[1-joiningClient];
    try {
      await joiner.waitForLoadState('networkidle');
      await joiner.goto(`/i/${eventId}/t/${'a'.repeat(64)}`);
      await expect(joiner.locator('[data-action="open-event-notes"]')).toBeVisible();
      expect(f.errors,'join navigation must not raise application errors').toEqual([]);
      expect(f.canonical.state.events[0].participantIds.filter(id=>id===`account-${ids[joiningClient]}`)).toHaveLength(1);
      // This case disconnects after the join finishes; interrupted membership
      // reads and late commits have separate recovery scenarios below.
      await expect.poll(()=>joiner.evaluate(()=>JSON.parse(localStorage.getItem('settle-friends-pending-event-joins')||'[]').length)).toBe(0);
      await joiner.waitForLoadState('networkidle');
      await f.offline(joiningClient,true);
      await newExpense(joiner,'הוצאה אחרי הצטרפות ללא חיבור','17');
      expect(f.errors,'offline expense must not raise application errors').toEqual([]);
      await f.offline(joiningClient,false);
      await expect(host.locator('.expense-row')).toContainText('הוצאה אחרי הצטרפות ללא חיבור');
      await expect.poll(()=>f.personal[joiningClient].state.events[0]?.expenses.length).toBe(1);
      await joiner.waitForLoadState('networkidle');
      expect(f.errors,'reconnection must not raise application errors').toEqual([]);
      await f.reloadClient(joiningClient);
      // A cleaned invitation retains its event destination across reload.
      await expect(joiner.locator('.expense-row')).toContainText('הוצאה אחרי הצטרפות ללא חיבור');
      await joiner.waitForLoadState('networkidle');
      expect(f.errors,'reload must not raise application errors').toEqual([]);
      // Reload was verified above. Return through the actual home action;
      // a second forced document navigation can abort WebKit's poll/preflight.
      await joiner.locator('.product-app-nav [data-action="home"]').first().click();
      await expect(joiner.locator('[data-screen-kind="home"]')).toBeVisible();
      await joiner.locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first().click();
      await expect(joiner.locator('.expense-row')).toContainText('הוצאה אחרי הצטרפות ללא חיבור');
      await expect.poll(()=>joiner.evaluate(()=>JSON.parse(localStorage.getItem('settle-friends-pending-event-joins')||'[]').length)).toBe(0);
      expect(f.canonical.state.events[0].expenses).toHaveLength(1);
      expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
    } finally {await f.close();}
  });
}

for(const joiningClient of [0,1]) {
  test(`a signed-out invite opens login and completes membership on ${joiningClient?'iPhone':'Android'}`,async({},testInfo)=>{
    const f=await fixture(testInfo,{joiningClient}),joiner=f.pages[joiningClient];
    try {
      await joiner.evaluate(()=>localStorage.removeItem('settle-friends-account-session'));
      await joiner.goto(`/i/${eventId}/t/${'a'.repeat(64)}`);
      const gate=joiner.locator('#public-account-auth-gate');
      await expect(gate).toBeVisible();
      expect(f.inviteRequests).toHaveLength(0);
      expect(f.canonical.state.events[0].participantIds).not.toContain(`account-${ids[joiningClient]}`);
      await gate.locator('input[name="email"]').fill(`qa-${joiningClient}@example.test`);
      await gate.locator('input[name="password"]').fill('Synthetic-password-123!');
      await gate.locator('button[type="submit"]').click();
      await expect(gate).toHaveCount(0);
      await expect(joiner.locator('[data-action="open-event-notes"]')).toBeVisible();
      expect(f.canonical.state.events[0].participantIds.filter(id=>id===`account-${ids[joiningClient]}`)).toHaveLength(1);
      await expect.poll(()=>joiner.evaluate(()=>localStorage.getItem('sogrim-pending-invite-handoff-v1'))).toBe(null);
      expect(f.personal[joiningClient].state.events).toHaveLength(1);
      expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
    } finally {await f.close();}
  });
}

test('an invitation survives a temporary membership-index failure during iPhone account login and joins automatically',async({},testInfo)=>{
  const f=await fixture(testInfo,{joiningClient:1}),joiner=f.pages[1];
  try {
    // Let the initial home requests finish before navigation cancels them.
    // The join flow below still injects and verifies the membership failure.
    await joiner.waitForLoadState('networkidle');
    f.failInvites(1,true);
    await joiner.goto(`/i/${eventId}/t/${'a'.repeat(64)}`);
    await expect(joiner.locator('#app .screen')).toBeVisible();
    // Observe the completed login branch, not the handoff stored before login.
    // Otherwise an early assertion can pass before the old code deletes it.
    await expect(joiner.locator('html')).not.toHaveClass(/account-auth-pending|account-auth-locked/);
    await expect.poll(()=>f.inviteRequests.length).toBeGreaterThan(0);
    await expect.poll(()=>joiner.evaluate(()=>Boolean(localStorage.getItem('sogrim-pending-invite-handoff-v1')))).toBe(true);
    expect(f.canonical.state.events[0].participantIds).not.toContain(`account-${ids[1]}`);
    f.failInvites(1,false);
    await joiner.evaluate(()=>window.dispatchEvent(new Event('online')));
    await expect.poll(()=>f.canonical.state.events[0].participantIds).toContain(`account-${ids[1]}`);
    await expect.poll(()=>joiner.evaluate(()=>localStorage.getItem('sogrim-pending-invite-handoff-v1'))).toBe(null);
    await expect(joiner.locator(`[data-action="open-event"][data-event-id="${eventId}"], [data-action="open-event-notes"]`).first()).toBeVisible();
    // The final navigation should test persisted membership, not cancel an
    // unrelated foreground GET and count WebKit's native abort as an app error.
    await joiner.waitForLoadState('networkidle');
    await joiner.goto('/');
    await expect(joiner.locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first()).toBeVisible();
    expect(f.personal[1].state.events.filter(event=>event.id===eventId)).toHaveLength(1);
    expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
  } finally {await f.close();}
});

test('cancelling a manual join leaves home visible when the committed server response arrives later',async({},testInfo)=>{
  const f=await fixture(testInfo,{joiningClient:1}),joiner=f.pages[1];
  try {
    const hold=f.holdNextInvite(1);
    // The current home exposes link entry through external invitations. Exercise
    // the retained manual handler with a synthetic launch control, then use its
    // real form, submit and cancel controls (no application functions replaced).
    await joiner.evaluate(()=>{
      const launch=document.createElement('button');launch.dataset.action='join-event-screen';
      launch.textContent='QA manual join entry';document.querySelector('#app').append(launch);
    });
    await joiner.locator('[data-action="join-event-screen"]').click();
    await joiner.locator('[data-action="join-event-link"]').fill(`${testInfo.project.use.baseURL}/i/${eventId}/t/${'a'.repeat(64)}`);
    await joiner.locator('[data-action="join-existing-event"]').click();
    await expect.poll(()=>hold.arrived).toBe(true);
    await joiner.locator('[data-action="cancel-join-event"]').click();
    hold.release();
    await expect.poll(()=>f.canonical.state.events[0].participantIds).toContain(`account-${ids[1]}`);
    await expect.poll(()=>joiner.evaluate(()=>JSON.parse(localStorage.getItem('settle-friends-pending-event-joins')||'[]').length)).toBe(0);
    await expect(joiner.locator('[data-screen-kind="home"]')).toBeVisible();
    await expect(joiner.locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first()).toBeVisible();
    expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
  } finally {await f.close();}
});

test('a user can save an expense while interrupted-join recovery has an older membership read in flight',async ({},testInfo)=>{
  const f=await fixture(testInfo),[a,b]=f.pages;
  try {
    await a.waitForLoadState('networkidle');
    const held=f.holdNextMembershipRead(0);
    await a.evaluate(({owner,eventId})=>{
      localStorage.setItem('settle-friends-pending-event-joins',JSON.stringify([{ownerUserId:owner,eventId,queuedAt:new Date().toISOString()}]));
      document.dispatchEvent(new Event('settle-friends:pending-join'));
    },{owner:ids[0],eventId});
    await expect.poll(()=>held.arrived).toBe(true);
    await newExpense(a,'הוצאה בזמן התאוששות הצטרפות','12.34');
    held.release();
    await expect(b.locator('.expense-row')).toContainText('הוצאה בזמן התאוששות הצטרפות');
    await expect.poll(()=>a.evaluate(()=>JSON.parse(localStorage.getItem('settle-friends-pending-event-joins')||'[]').length),{timeout:15000}).toBe(0);
    for(let i=0;i<2;i++) {
      await expect.poll(()=>storedEvent(f.pages[i],f.personal[i].id).then(event=>event.expenses.map(expense=>expense.total))).toEqual([1234]);
    }
    expect(f.canonical.state.events[0].expenses).toHaveLength(1);
    expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
  } finally {await f.close();}
});

for (const reconnectOrder of [[0, 1], [1, 0]]) {
  test(`both offline devices preserve expenses and notes when reconnecting ${reconnectOrder.join('-')}`, async ({},testInfo) => {
    const f = await fixture(testInfo);
    try {
      for (let i=0; i<2; i++) await f.offline(i,true);
      for (let i=0; i<2; i++) {
        await newExpense(f.pages[i], `הוצאה אופליין ${i}`, i ? '20.03' : '10.01');
        await f.pages[i].locator('[data-action="open-event-notes"]').click();
        await newNote(f.pages[i], `פתק אופליין ${i}`, `נשמר במכשיר ${i}`);
        await saveNote(f.pages[i]);
      }
      expect(f.canonical.state.events[0].expenses).toHaveLength(0);
      for (const i of reconnectOrder) {
        await f.offline(i,false);
        await expect.poll(() => f.pages[i].evaluate(spaceId => localStorage.getItem(`settle-friends-pending-sync:${spaceId}`),f.personal[i].id)).toBeNull();
      }
      await expect.poll(() => f.canonical.state.events[0].expenses.length).toBe(2);
      const canonical = f.canonical.state.events[0];
      expect(canonical.expenses.map(expense=>expense.total).sort((a,b)=>a-b)).toEqual([1001,2003]);
      expect(new Set(canonical.expenses.map(expense=>expense.id)).size).toBe(2);
      expect(canonical.notes).toHaveLength(2);
      for (let i=0; i<2; i++) {
        await expect.poll(async () => (await storedEvent(f.pages[i],f.personal[i].id))?.expenses.map(expense=>expense.id).sort()).toEqual(canonical.expenses.map(expense=>expense.id).sort());
        for(let j=0;j<2;j++) await expect(f.pages[i].getByText(`פתק אופליין ${j}`,{exact:true})).toBeVisible();
        await f.pages[i].waitForLoadState('networkidle'); await f.reloadClient(i);
        await expect(f.pages[i].locator('[data-screen-kind="home"]')).toBeVisible();
        expect((await storedEvent(f.pages[i],f.personal[i].id)).expenses.reduce((sum,expense)=>sum+expense.total,0)).toBe(3004);
      }
      expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
    } finally { await f.close(); }
  });
}

test('an offline edit cannot resurrect a note deleted by the other device', async ({},testInfo) => {
  const f = await fixture(testInfo), [a,b] = f.pages;
  try {
    for(const page of f.pages) await page.locator('[data-action="open-event-notes"]').click();
    await newNote(a,'פתק לפני מחיקה','תוכן משותף'); await saveNote(a);
    await expect(b.getByText('פתק לפני מחיקה',{exact:true})).toBeVisible();
    const id=f.canonical.state.events[0].notes[0].id;
    await f.offline(1,true); await noteCard(b,id).click();
    await b.locator('[data-action="event-note-body"]').fill('עריכה במכשיר מנותק');
    await noteCard(a,id).click(); await a.locator('[data-action="request-delete-event-note"]').click();
    await a.locator('[data-action="confirm-important-action"]').click();
    await expect.poll(()=>f.canonical.state.events[0].deletedNotes.some(note=>note.id===id)).toBe(true);
    await saveNote(b); await f.offline(1,false);
    for(const page of f.pages) await expect(noteCard(page,id)).toHaveCount(0);
    await expect.poll(()=>b.evaluate(spaceId=>localStorage.getItem(`settle-friends-pending-sync:${spaceId}`),f.personal[1].id)).toBeNull();
    expect(f.canonical.state.events[0].notes.some(note=>note.id===id)).toBe(false);
    expect(f.canonical.state.events[0].deletedNotes.filter(note=>note.id===id)).toHaveLength(1);
    expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
  } finally { await f.close(); }
});

for(const author of [0,1])test(`closed event ordering delivers the retained offline payment from ${author?'iPhone':'Android'} after restart`,async({},testInfo)=>{
 const f=await fixture(testInfo,{withExpense:true,withClosedExpenseOrder:true}),page=f.pages[author],peer=f.pages[1-author];
 const action=(p,name)=>p.locator(`.settlement-transfer-board [data-action="${name}"]`);
 const pending=()=>page.evaluate(id=>JSON.parse(localStorage.getItem(`settle-friends-pending-sync:${id}`)||'null'),f.personal[author].id);
 try{
  for(const p of f.pages)await p.locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
  await f.pages[0].locator('[data-action="close-event"]').first().click();await f.pages[0].locator('[data-action="confirm-close-event"]').click();
  await expect(action(page,'mark-paid')).toHaveCount(1);
  const expenses=structuredClone(f.canonical.state.events[0].expenses);
  f.cloudUnavailable(author,true);await action(page,'mark-paid').click();
  await expect.poll(()=>pending().then(s=>s?.events[0]?.transfers.some(t=>t.status==='paid')||false)).toBe(true);
  // Model the representation retained by an older replica, keeping all actual
  // UI-created payment intent. No amount, expense field or receipt is edited.
  await page.evaluate(({space,eventId})=>{
   for(const key of [`settle-friends-state:${space}`,`settle-friends-pending-sync:${space}`]){
    const state=JSON.parse(localStorage.getItem(key));state.events.find(e=>e.id===eventId).expenses.reverse();localStorage.setItem(key,JSON.stringify(state));
   }
  },{space:f.personal[author].id,eventId});
  await f.reloadClient(author);await expect(page.locator('[data-screen-kind="home"]')).toBeVisible();
  expect((await pending()).events.find(e=>e.id===eventId).transfers.some(t=>t.status==='paid')).toBe(true);
  expect(f.canonical.state.events[0].transfers.every(t=>t.status==='pending')).toBe(true);
  f.cloudUnavailable(author,false);await page.evaluate(()=>window.dispatchEvent(new Event('online')));
  await expect.poll(()=>f.canonical.state.events[0].transfers.some(t=>t.status==='paid')).toBe(true);
  await expect.poll(pending).toBeNull();
  await expect(action(peer,'mark-pending')).toHaveCount(1);
  expect(f.canonical.state.events[0].expenses).toEqual(expenses);expect(f.canonical.state.events[0].locked).toBe(true);
  expect(f.rejectedSharedWrites.filter(w=>w.reason==='locked-expense-mutation')).toEqual([]);
  expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
 }finally{
  await testInfo.attach('closed-order-delivery',{body:JSON.stringify({author,rejected:f.rejectedSharedWrites.filter(w=>w.reason==='locked-expense-mutation').length}),contentType:'application/json'});
  await f.close();
 }
});

test('offline payment confirmation survives peer reopening and preserves the same transfer with undo', async ({},testInfo) => {
  const f=await fixture(testInfo,{withExpense:true}),[a,b]=f.pages;
  const paymentAction = (page, action) => page.locator(`.settlement-transfer-board [data-action="${action}"]`);
  try {
    for(const page of f.pages) await page.locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
    await a.locator('[data-action="close-event"]').first().click();
    await a.locator('[data-action="confirm-close-event"]').click();
    await expect(paymentAction(b,'mark-paid')).toHaveCount(1);
    const original=structuredClone(f.canonical.state.events[0].transfers[0]);
    expect(original.amount).toBe(6000);
    await f.offline(1,true); await paymentAction(b,'mark-paid').click();
    await expect(paymentAction(b,'mark-pending')).toHaveCount(1);
    await a.locator('[data-action="open-event-notes"]').click();
    const closedNotes = a.locator('[data-screen-kind="event-notes"]');
    await expect(closedNotes.locator('.event-notes-heading-copy')).toContainText('האירוע סגור. הפתקים זמינים לקריאה.');
    await expect(closedNotes.locator('[data-action="new-event-note"]')).toBeDisabled();
    await a.locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
    await a.locator('[data-action="reopen-event"]').first().click();
    await a.locator('[data-action="confirm-important-action"]').click();
    await a.locator('[data-action="open-event-notes"]').click();
    await newNote(a,'פתק בזמן תשלום אופליין','הסכום נשמר'); await saveNote(a);
    await f.offline(1,false);
    await expect.poll(()=>f.canonical.state.events[0].transfers.find(t=>t.id===original.id)?.status).toBe('paid');
    expect(f.canonical.state.events[0].transfers.filter(t=>t.id===original.id)).toHaveLength(1);
    expect(f.canonical.state.events[0].transfers.find(t=>t.id===original.id).amount).toBe(6000);
    await expect.poll(()=>storedEvent(b,f.personal[1].id).then(event=>event.notes.some(n=>n.title==='פתק בזמן תשלום אופליין'))).toBe(true);
    await a.locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
    await expect(paymentAction(a,'mark-pending')).toHaveCount(1);
    await paymentAction(a,'mark-pending').click();
    await expect.poll(()=>f.canonical.state.events[0].transfers.find(t=>t.id===original.id)?.status).toBe('pending');
    await a.locator('[data-action="close-event"]').first().click();
    await a.locator('[data-action="confirm-close-event"]').click();
    await expect(paymentAction(b,'mark-paid')).toHaveCount(1);
    expect(f.canonical.state.events[0].transfers.find(t=>t.id===original.id).amount).toBe(6000);
    expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
  } finally { await f.close(); }
});

test('an interrupted link recovers at a new time and is confirmed on both devices',async ({},testInfo)=>{
  const f=await fixture(testInfo,{withAccountLink:true,withInterruptedLink:true});
  const [a,b]=f.pages,guest='guest-existing-person',target=`account-${ids[1]}`;
  try {
    await expect.poll(()=>a.evaluate(()=>JSON.parse(localStorage.getItem('settle-friends-pending-account-links')||'[]').length)).toBe(0);
    await expect.poll(()=>f.canonical.state.events[0].participantIds.includes(guest)).toBe(false);
    expect(f.canonical.state.events[0].expenses[0].payers).toEqual([{participantId:target,amount:9000}]);
    const proof=f.canonical.state.events[0].participantAccountLinks.find(link=>link.sourceParticipantId===guest);
    expect(proof.linkedAt).not.toBe('2026-08-01T00:00:00.000Z');
    for(const page of [a,b]) {
      await page.locator(`[data-action="open-event-participants"][data-event-id="${eventId}"]`).click();
      await expect(page.getByText('אורח לפני חיבור',{exact:true})).toHaveCount(0);
      // The expense ledger also renders payer names behind the participant roster.
      await expect(page.locator(`.event-participant-roster-modal .event-participant-roster-row[data-participant-id="${target}"]`)
        .getByText('בודק אייפון',{exact:true})).toBeVisible();
    }
    await f.reloadClient(0);
    await expect(a.locator('[data-screen-kind="home"]')).toBeVisible();
    expect(await a.evaluate(()=>JSON.parse(localStorage.getItem('settle-friends-pending-account-links')||'[]'))).toEqual([]);
    const oldIntent=await a.evaluate(spaceId=>JSON.parse(localStorage.getItem(`settle-friends-pending-sync:${spaceId}`)),f.personal[0].id);
    expect(oldIntent.events.find(e=>e.id==='unrelated-pending-event').notes[0].body).toBe('לא למחוק');
    expect(f.canonical.state.events[0].participantAccountLinks.filter(link=>link.sourceParticipantId===guest)).toEqual([proof]);
    expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
  } finally {await f.close();}
});

for (const author of [0,1]) {
  test(`a confirmed note survives a personal receipt failure without a false group warning on ${author?'iPhone':'Android'}`, async ({},testInfo)=>{
    const f=await fixture(testInfo), a=f.pages[author], b=f.pages[1-author];
    const title=`פתק שאושר בשרת ${author}`;
    const restartCompletedDelivery = async () => {
      // Freeze poll/retry timers only for this quiescent restart. Otherwise a
      // new poll can start between networkidle and reload, and WebKit reports
      // its intercepted fetch abort as a pageerror even when JS catches it.
      // Mid-request recovery is exercised separately; error guards stay strict.
      await a.clock.pauseAt(Date.now() + 50);
      await a.waitForLoadState('networkidle');
      await f.reloadClient(author,{waitUntil:'domcontentloaded'});
      await a.clock.resume();
    };
    try {
      for(const page of f.pages) await page.locator('[data-action="open-event-notes"]').click();
      f.failWorkspace(author,403);
      await newNote(a,title,'העותק המשותף נשמר גם כשהעותק האישי מתעכב');
      await saveNote(a);
      await expect(b.getByText(title,{exact:true})).toBeVisible({timeout:10000});
      await expect.poll(()=>a.evaluate(spaceId=>{
        const pending=JSON.parse(localStorage.getItem(`settle-friends-pending-sync:${spaceId}`)||'null');
        return {pending:!!pending,eventIds:pending?.__pendingSync?.selection?.eventIds};
      },f.personal[author].id)).toEqual({pending:true,eventIds:[]});
      await expect(a.locator('[data-inline-sync-status]:visible')).toHaveCount(0);
      const noteId=f.canonical.state.events[0].notes.find(n=>n.title===title).id;
      const writesBeforeRestart=f.writes.filter(w=>w.client===author).length;
      // Restart while the personal receipt is still rejected. The account-level
      // warning remains truthful, but this confirmed group must stay unmarked.
      // This scenario restarts a completed failed delivery, not a transport
      // mid-request. WebKit reports CORS errors for intercepted cross-origin
      // fetches aborted by reload, even in an isolated page with caught fetches.
      // Keep strict page-error assertions; settle the current pass first.
      await restartCompletedDelivery();
      await expect(a.locator('[data-screen-kind="home"]')).toBeVisible();
      await expect(a.locator('[data-inline-sync-status]:visible')).toHaveCount(1);
      await a.locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first().click();
      await a.locator('[data-action="open-event-notes"]').click();
      await expect(noteCard(a,noteId)).toBeVisible();
      await expect(a.locator('[data-inline-sync-status]:visible')).toHaveCount(0);
      await a.screenshot({path:testInfo.outputPath('confirmed-group-personal-receipt-pending.png')});
      f.failWorkspace(author,0);
      await restartCompletedDelivery();
      // Permanent receipt denials stay held across restart. Recovery must be
      // explicitly requested and ACK only the personal index, never republish
      // the already-confirmed shared note.
      await expect(a.locator('[data-sync-account-summary]')).toBeVisible();
      expect(await a.evaluate(spaceId=>localStorage.getItem(`settle-friends-pending-sync:${spaceId}`),f.personal[author].id)).not.toBeNull();
      // Home keeps account failures in a collapsed disclosure. Exercise its
      // actual user action before retry; the receipt and no-republish checks
      // below still decide whether recovery succeeded on both clients.
      const pendingNotice=a.locator('[data-sync-account-summary] [data-sync-pending-notice]');
      await expect(pendingNotice).not.toHaveAttribute('open','');
      await expect(a.locator('[data-sync-account-summary] [data-sync-retry]')).toBeHidden();
      await pendingNotice.locator(':scope > summary').click();
      await expect(pendingNotice).toHaveAttribute('open','');
      await a.locator('[data-sync-account-summary] [data-sync-retry]').click();
      await expect.poll(()=>a.evaluate(spaceId=>localStorage.getItem(`settle-friends-pending-sync:${spaceId}`),f.personal[author].id)).toBe(null);
      expect(f.writes.filter(w=>w.client===author)).toHaveLength(writesBeforeRestart);
      expect(f.personal[author].state.events.find(e=>e.id===eventId).notes.filter(n=>n.id===noteId)).toHaveLength(1);
      await expect(noteCard(b,noteId)).toBeVisible();
      expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
    } finally {await f.close();}
  });
}

test('an account link reaches the other device while an unrelated event remains pending', async ({},testInfo)=>{
  const f=await fixture(testInfo,{withAccountLink:true}),[a,b]=f.pages;
  const guest='guest-existing-person',target=`account-${ids[1]}`;
  try {
    for(const page of f.pages) await page.locator(`[data-action="open-event-participants"][data-event-id="${eventId}"]`).click();
    // The recipient keeps an old event while writing offline. Reconnect must
    // retain that work and the link receipt, including after a process restart.
    await f.offline(1,true);
    await b.getByRole('button',{name:'חזרה לאירוע',exact:true}).click();
    await newExpense(b,'הוצאה שנכתבה לפני האיחוד','12.34');
    await b.locator('[data-action="open-event-notes"]').click();
    await newNote(b,'פתק שנכתב לפני האיחוד','הטיוטה הישנה נשמרת אחרי חיבור החשבון');
    await saveNote(b);
    await b.locator(`[data-action="open-event-participants"][data-event-id="${eventId}"]`).click();
    await a.locator(`[data-action="open-event-participant-profile"][data-participant-id="${guest}"]`).click();
    await a.locator('[data-action="open-event-participant-link"]').click();
    await a.locator(`[data-action="link-offline-participant-account"][data-source-participant-id="${guest}"][data-target-participant-id="${target}"]`).click();
    const confirmation=a.locator('.important-action-dialog[role="alertdialog"]');
    await expect(confirmation).toBeVisible();
    const started=performance.now();await confirmation.locator('[data-action="confirm-important-action"]').click();
    await expect.poll(()=>f.canonical.state.events[0].participantIds.includes(guest),{timeout:12000}).toBe(false);
    await f.offline(1,false);
    await expect.poll(()=>b.evaluate(({spaceId,eventId,guest,target})=>{
      const event=JSON.parse(localStorage.getItem(`settle-friends-state:${spaceId}`))?.events?.find(e=>e.id===eventId);
      return {guestActive:event?.participantIds.includes(guest),targetActive:event?.participantIds.includes(target),
        payer:event?.expenses?.find(e=>e.id==='guest-expense')?.payers?.[0]?.participantId,total:event?.expenses?.find(e=>e.id==='guest-expense')?.total};
    },{spaceId:f.personal[1].id,eventId,guest,target}),{timeout:10000}).toEqual({guestActive:false,targetActive:true,payer:target,total:9000});
    await expect(b.locator(`[data-action="open-event-participant-profile"][data-participant-id="${guest}"]`)).toHaveCount(0);
    await expect.poll(()=>a.evaluate(()=>JSON.parse(localStorage.getItem('settle-friends-pending-account-links')||'[]').length)).toBe(0);
    const pending=await a.evaluate(spaceId=>JSON.parse(localStorage.getItem(`settle-friends-pending-sync:${spaceId}`)||'null'),f.personal[0].id);
    expect(pending?.events.find(e=>e.id==='unrelated-pending-event')?.notes.some(n=>n.id==='keep-pending-note')).toBe(true);
    expect(f.rejectedSiblingWrites).toBeGreaterThan(0);
    expect(f.canonical.state.events[0].participantAccountLinks).toEqual(expect.arrayContaining([expect.objectContaining({sourceParticipantId:guest,targetParticipantId:target})]));
    await expect.poll(()=>f.canonical.state.events[0].notes.some(note=>note.title==='פתק שנכתב לפני האיחוד')).toBe(true);
    await expect.poll(()=>f.canonical.state.events[0].expenses.find(expense=>expense.name==='הוצאה שנכתבה לפני האיחוד')?.total).toBe(1234);
    for(const expense of f.canonical.state.events[0].expenses) {
      expect(expense.sharedByParticipantIds).not.toContain(guest);
      expect(expense.payers.some(payer=>payer.participantId===guest)).toBe(false);
    }
    expect(f.canonical.state.events[0].expenses.reduce((sum,expense)=>sum+expense.total,0)).toBe(10234);
    await expect.poll(()=>b.evaluate(spaceId=>localStorage.getItem(`settle-friends-pending-sync:${spaceId}`),f.personal[1].id)).toBeNull();
    await b.waitForLoadState('networkidle');await f.reloadClient(1);
    await b.locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first().click();
    await b.locator(`[data-action="open-event-participants"][data-event-id="${eventId}"]`).click();
    await expect(b.locator(`[data-action="open-event-participant-profile"][data-participant-id="${guest}"]`)).toHaveCount(0);
    expect(f.canonical.state.events[0].participantAccountLinks).toEqual(expect.arrayContaining([expect.objectContaining({sourceParticipantId:guest,targetParticipantId:target})]));
    expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
    for(let i=0;i<2;i++)await f.pages[i].screenshot({path:testInfo.outputPath(`link-final-${i}.png`)});
    console.log(JSON.stringify({kind:'two-browser-account-link-with-pending-sibling',deliveredMs:Math.round(performance.now()-started),rejectedSiblingWrites:f.rejectedSiblingWrites,unrelatedIntentRetained:true}));
  }catch(error){
      console.log(JSON.stringify({linkLogs:f.linkLogs,errors:f.errors,writeCount:f.writes.length,rejectedSiblingWrites:f.rejectedSiblingWrites,
        visibleOwnerText:await a.locator('body').innerText().catch(()=>''),}));
      await a.screenshot({path:testInfo.outputPath('link-failure.png')}).catch(()=>{});
      throw error;
  }finally{
    await f.close();
  }
});

for (const author of [0, 1]) for (const dismiss of [false, true]) test(`account-link progress is immediate and finishes on both rosters from ${author ? 'iPhone' : 'Android'}${dismiss ? ' after dismissing progress' : ''}`, async ({}, testInfo) => {
  const f = await fixture(testInfo, {withAccountLink:true,withCompetingLinks:true});
  const [a,b] = [f.pages[author],f.pages[1-author]];
  const guest = 'guest-existing-person', target = `account-${ids[1-author]}`;
  const hold = f.holdNextAccountLinkWrite(author);
  try {
    for (const page of f.pages) await page.locator(`[data-action="open-event-participants"][data-event-id="${eventId}"]`).click();
    await a.locator(`[data-action="open-event-participant-profile"][data-participant-id="${guest}"]`).click();
    await a.locator('[data-action="open-event-participant-link"]').click();
    await a.locator(`[data-action="link-offline-participant-account"][data-target-participant-id="${target}"]`).click();
    const confirmation = a.locator('.important-action-dialog[role="alertdialog"]');
    await confirmation.locator('[data-action="confirm-important-action"]').click();
    await expect(confirmation).toHaveAttribute('aria-busy', 'true');
    await expect(confirmation.locator('[data-action="confirm-important-action"]')).toBeDisabled();
    await expect(confirmation).toContainText('מקשרים את החשבון');
    await expect(confirmation.locator('.important-action-impact')).toHaveCount(0);
    await expect.poll(() => hold.arrived).toBe(true);
    expect(f.canonical.state.events[0].participantIds).toContain(guest);
    await expect(b.locator(`[data-action="open-event-participant-profile"][data-participant-id="${guest}"]`)).toBeVisible();
    const originalViewport = a.viewportSize();
    for (const viewport of [{width:320,height:800},{width:844,height:390},originalViewport]) {
      await a.setViewportSize(viewport);
      const box = await confirmation.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1);
      const back = confirmation.getByRole('button', {name:'חזרה למשתתפים',exact:true});
      await back.scrollIntoViewIfNeeded();
      await expect(back).toBeEnabled();
      await back.click({trial:true});
    }
    await a.screenshot({path:testInfo.outputPath('account-link-progress.png')});
    if (dismiss) {
      await confirmation.getByRole('button', {name:'חזרה למשתתפים',exact:true}).click();
      await expect(confirmation).toHaveCount(0);
      await expect(a.locator('.event-participant-roster-modal')).toBeVisible();
      await expect(a.locator('.event-participant-roster-modal')).not.toContainText(/קישרנו|מופיע עכשיו/);
    }
    hold.release();
    await expect(confirmation).toHaveCount(0);
    await expect(a.locator('.event-participant-roster-modal')).toBeVisible();
    await expect(a.locator('.event-participant-roster-modal')).toContainText(/קישרנו|מופיע עכשיו/);
    const success = a.locator('.event-participant-notice.is-account-link-success');
    await expect(success).toBeVisible();
    await expect(success.locator('svg')).toHaveCount(1);
    expect((await success.boundingBox()).height).toBeLessThan(100);
    for (const page of f.pages) {
      const roster = page.locator('.event-participant-roster-modal');
      await expect(roster.locator(`[data-action="open-event-participant-profile"][data-participant-id="${guest}"]`)).toHaveCount(0);
      await expect(roster.locator(`.event-participant-roster-row[data-participant-id="${target}"]`)).toHaveCount(1);
      await expect(page.locator('body')).not.toContainText(/נשמר במכשיר|ממתין לסנכרון|מכינים חיבור מאובטח|מקשרים את החשבון/);
    }
    await expect.poll(() => a.evaluate(() => JSON.parse(localStorage.getItem('settle-friends-pending-account-links') || '[]').length)).toBe(0);
    expect(f.canonical.state.events[0].participantAccountLinks).toHaveLength(1);
    expect(f.canonical.state.events[0].expenses[0].payers).toEqual([{participantId:target,amount:9000}]);
    expect(f.canonical.state.events[0].expenses[0].total).toBe(9000);
    await a.screenshot({path:testInfo.outputPath('account-link-complete.png')});
    await a.getByRole('button', {name:'חזרה לאירוע',exact:true}).click();
    await expect(a.locator('.event-modal')).toHaveCount(0);
    expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
  } finally { hold.release(); await f.close(); }
});

test('two administrators cannot relink the same guest to different accounts during a write race', async ({}, testInfo) => {
  const f = await fixture(testInfo, {withAccountLink:true, withCompetingLinks:true});
  const [a,b] = f.pages, guest = 'guest-existing-person', winner = `account-${ids[1]}`;
  const winnerHold = f.holdNextAccountLinkWrite(0);
  const hold = f.holdNextAccountLinkWrite(1);
  const confirmLink = async (page,target) => {
    await page.locator(`[data-action="open-event-participants"][data-event-id="${eventId}"]`).click();
    await page.locator(`[data-action="open-event-participant-profile"][data-participant-id="${guest}"]`).click();
    await page.locator('[data-action="open-event-participant-link"]').click();
    await page.locator(`[data-action="link-offline-participant-account"][data-target-participant-id="${target}"]`).click();
    await page.locator('.important-action-dialog [data-action="confirm-important-action"]').click();
  };
  try {
    await confirmLink(a, winner);
    await expect.poll(()=>winnerHold.arrived).toBe(true);
    // Prepare the losing decision later, so its expense clock is newer even
    // though the other administrator's link wins the canonical write.
    await confirmLink(b, `account-${ids[0]}`);
    await expect.poll(()=>hold.arrived).toBe(true);
    winnerHold.release();
    await expect.poll(()=>f.canonical.state.events[0].participantAccountLinks?.[0]?.targetParticipantId).toBe(winner);
    hold.release();
    await expect.poll(()=>f.conflicts).toBeGreaterThan(0);
    await expect.poll(()=>b.evaluate(()=>JSON.parse(localStorage.getItem('settle-friends-pending-account-links')||'[]').length)).toBe(0);
    await expect.poll(()=>b.evaluate(spaceId=>localStorage.getItem(`settle-friends-pending-sync:${spaceId}`),f.personal[1].id)).toBeNull();
    for (const write of f.writes.filter(write=>write.event.participantAccountLinks?.length)) {
      expect(write.event.participantAccountLinks[0].targetParticipantId).toBe(winner);
      expect(write.event.expenses.find(expense=>expense.id==='guest-expense').payers[0].participantId).toBe(winner);
    }
    // Reload the rejected device and verify the accepted decision is what the
    // participant sees, with no rejected identity or durable retry left behind.
    await f.reloadClient(1);
    await b.locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first().click();
    await b.locator(`[data-action="open-event-participants"][data-event-id="${eventId}"]`).click();
    await expect(b.locator(`[data-action="open-event-participant-profile"][data-participant-id="${guest}"]`)).toHaveCount(0);
    await expect.poll(()=>b.evaluate(({spaceId,eventId})=>{
      const event=JSON.parse(localStorage.getItem(`settle-friends-state:${spaceId}`)).events.find(event=>event.id===eventId);
      return {target:event.participantAccountLinks?.[0]?.targetParticipantId,payer:event.expenses[0].payers[0].participantId,total:event.expenses[0].total};
    },{spaceId:f.personal[1].id,eventId})).toEqual({target:winner,payer:winner,total:9000});
    expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
  } catch (error) {
    console.log(JSON.stringify({linkLogs:f.linkLogs,errors:f.errors,conflicts:f.conflicts,
      canonicalLink:f.canonical.state.events[0].participantAccountLinks,
      canonicalPayers:f.canonical.state.events[0].expenses.map(expense=>expense.payers)}));
    throw error;
  } finally { winnerHold.release(); hold.release(); await f.close(); }
});

test('Android-profile Chromium and iPhone-profile WebKit note UIs deliver create, peer edit, offline recovery and delete', async ({}, testInfo) => {
  const f = await fixture(testInfo), [a, b] = f.pages, timings = [];
  const measure = (name, start) => timings.push({name, milliseconds: Math.round(performance.now()-start)});
  try {
    for (const page of f.pages) await page.locator('[data-action="open-event-notes"]').click();
    await newNote(a, 'פתק מאנדרואיד', 'גרסה ראשונה');
    let started = performance.now(); await saveNote(a);
    await expect(b.getByText('פתק מאנדרואיד', {exact: true})).toBeVisible({timeout: 5000});
    measure('android-save-to-iphone-note', started);
    const id = f.canonical.state.events[0].notes.find(note => note.title==='פתק מאנדרואיד').id;
    await noteCard(b, id).click();
    await b.locator('[data-action="event-note-body"]').fill('עריכה מהאייפון');
    started = performance.now(); await saveNote(b);
    await expect(noteCard(a, id)).toContainText('עריכה מהאייפון', {timeout: 5000});
    measure('iphone-edit-to-android-note', started);
    await f.offline(1, true);
    await newNote(b, 'פתק ללא רשת', 'טיוטה באייפון'); await saveNote(b);
    await expect(b.locator('.event-note-modal')).toHaveCount(0);
    await expect(b.locator('[data-inline-sync-status]:visible')).toHaveCount(0);
    expect(await b.evaluate(() => Object.keys(localStorage).some(key => key.includes('pending-sync') && localStorage.getItem(key).includes('טיוטה באייפון')))).toBe(true);
    expect(f.canonical.state.events[0].notes.some(note => note.title==='פתק ללא רשת')).toBe(false);
    started = performance.now(); await f.offline(1, false);
    await expect(a.getByText('פתק ללא רשת', {exact: true})).toBeVisible({timeout: 8000});
    measure('reconnect-iphone-offline-note-to-android', started);
    await expect.poll(() => b.evaluate(spaceId => localStorage.getItem(`settle-friends-pending-sync:${spaceId}`), f.personal[1].id)).toBeNull();
    expect(f.canonical.state.events[0].notes.filter(note => note.title==='פתק ללא רשת')).toHaveLength(1);
    await noteCard(a, id).click();
    await a.locator('[data-action="request-delete-event-note"]').click();
    started = performance.now(); await a.locator('[data-action="confirm-important-action"]').click();
    await expect(noteCard(b, id)).toHaveCount(0, {timeout: 5000});
    measure('android-note-delete-to-iphone', started);
    expect(f.canonical.state.events[0].deletedNotes.filter(note => note.id===id)).toHaveLength(1);
    expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
    for (let i=0; i<2; i++) await f.pages[i].screenshot({path: testInfo.outputPath(`notes-final-${i}.png`)});
  } finally {
    console.log(JSON.stringify({kind: 'two-browser-ui-synthetic-backend', timings,
      canonicalWrites: f.writes.length, unexpectedWrites: f.unexpectedWrites, errors: f.errors}));
    await f.close();
  }
});

test('concurrent note field edits converge after an actual compare-and-swap conflict', async ({}, testInfo) => {
  const f=await fixture(testInfo), [a,b]=f.pages;
  try {
    for(const page of f.pages) await page.locator('[data-action="open-event-notes"]').click();
    await newNote(a,'כותרת מקורית','תוכן מקורי'); await saveNote(a);
    await expect(b.getByText('כותרת מקורית',{exact:true})).toBeVisible();
    const id=f.canonical.state.events[0].notes[0].id;
    for(let i=0;i<2;i++) await expect.poll(()=>f.pages[i].evaluate(spaceId=>localStorage.getItem(`settle-friends-pending-sync:${spaceId}`),f.personal[i].id)).toBeNull();
    await noteCard(a,id).click(); await noteCard(b,id).click();
    await a.locator('[data-action="event-note-title"]').fill('כותרת מאנדרואיד');
    await b.locator('[data-action="event-note-body"]').fill('תוכן מהאייפון');
    f.collideNextWrites();
    const started=performance.now(); await Promise.all([saveNote(a),saveNote(b)]);
    for(const page of f.pages) {
      await expect(page.locator('.event-note-modal')).toHaveCount(0);
      await expect(noteCard(page,id)).toContainText('כותרת מאנדרואיד');
      await expect(noteCard(page,id)).toContainText('תוכן מהאייפון');
    }
    expect(f.conflicts).toBeGreaterThan(0);
    expect(f.canonical.state.events[0].notes).toHaveLength(1);
    expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
    console.log(JSON.stringify({kind:'two-browser-concurrent-note-fields',convergedMs:Math.round(performance.now()-started),conflicts:f.conflicts,notes:1}));
  } finally {await f.close();}
});

for (const actor of [0,1]) test(`repayment plan changes on ${actor ? 'iPhone' : 'Android'} reach an offline peer and survive refresh`, async ({}, testInfo) => {
  const f=await fixture(testInfo,{withRepaymentPlan:true,managingClient:actor});
  const manager=f.pages[actor],peer=f.pages[1-actor];
  const rows=page=>page.locator('.settlement-transfer-board .transfer-row');
  const choose=async mode=>{
    await manager.locator('[data-action="open-event-settings"]').first().click();
    await manager.locator('[data-settings-section="repayment"]').click();
    const option=manager.locator(`[data-action="set-event-repayment-mode"][data-repayment-mode="${mode}"]`);
    await option.click();
    await expect(option).toHaveAttribute('aria-checked','true');
    await manager.locator('[data-action="event-settings-back"]').click();
    await manager.locator('[data-action="close-event-dialog"]').click();
    await manager.locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
  };
  try {
    await peer.locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
    await expect(rows(peer)).toHaveCount(4);
    await f.offline(1-actor,true);
    await choose('optimized');
    await expect(rows(manager)).toHaveCount(2);
    await expect.poll(()=>f.writes.some(w=>w.client===actor && w.event.directSettlementTransfers===false && w.event.transfers.length===2)).toBe(true);
    expect(f.canonical.state.events[0].transfers.map(t=>t.amount)).toEqual([10000,10000]);
    await expect(rows(peer)).toHaveCount(4);
    await f.offline(1-actor,false);
    await expect(rows(peer)).toHaveCount(2);
    // The manager can also queue a change while offline. Reconnection must
    // publish the four direct routes, not restore the previous smart plan.
    await f.offline(actor,true);
    await choose('direct');
    await expect(rows(manager)).toHaveCount(4);
    await expect(rows(peer)).toHaveCount(2);
    await f.offline(actor,false);
    await expect(rows(peer)).toHaveCount(4);
    await expect.poll(()=>f.canonical.state.events[0].transfers.length).toBe(4);
    // Reopen both independent clients after EACH direction, not only after the
    // smart choice. A correct label alone is insufficient: inspect actual rows.
    for(const [mode,count,amount] of [['optimized',2,10000],['direct',4,5000],['optimized',2,10000]]) {
      await choose(mode);
      await expect(rows(peer)).toHaveCount(count);
      await expect.poll(()=>f.canonical.state.events[0].directSettlementTransfers).toBe(mode==='direct');
      expect(f.canonical.state.events[0].transfers.map(t=>t.amount)).toEqual(Array(count).fill(amount));
      for(let i=0;i<2;i++) {
        await f.reloadClient(i);
        await f.pages[i].locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first().click();
        await f.pages[i].locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
        await expect(rows(f.pages[i])).toHaveCount(count);
        await expect(rows(f.pages[i]).first()).toContainText((amount/100).toFixed(2));
        await expect(f.pages[i].getByText(/נשמר במכשיר|ממתין לסנכרון/)).toHaveCount(0);
        await f.pages[i].screenshot({path:testInfo.outputPath(`repayment-${mode}-${i}.png`)});
      }
      expect(f.canonical.state.events[0].expenses).toEqual(repaymentModeFixture([...f.canonical.state.events[0].participantIds]).events[0].expenses);
    }
    expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
  } finally {await f.close();}
});

for (const actor of [0,1]) test(`first published 998 smart route stays identical after ${actor ? 'iPhone rounding and reordered participants' : 'Android'} method switches and offline reloads`, async ({}, testInfo) => {
  const f = await fixture(testInfo, {withStableRepaymentPlan:true, withRoundedStablePlan:actor === 1, managingClient:actor});
  const manager = f.pages[actor], peer = f.pages[1-actor];
  const smartPlan = structuredClone(f.canonical.state.events[0].transfers);
  const rows = page => page.locator('.settlement-transfer-board .transfer-row');
  const choose = async mode => {
    await manager.locator('[data-action="open-event-settings"]').first().click();
    await manager.locator('[data-settings-section="repayment"]').click();
    const option = manager.locator(`[data-action="set-event-repayment-mode"][data-repayment-mode="${mode}"]`);
    await option.click();
    await expect(option).toHaveAttribute('aria-checked', 'true');
    await manager.locator('[data-action="event-settings-back"]').click();
    await manager.locator('[data-action="close-event-dialog"]').click();
    await manager.locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
  };
  try {
    await peer.locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
    await expect(rows(peer)).toHaveCount(3);
    await f.offline(1-actor, true);
    await choose('direct');
    await expect.poll(() => f.canonical.state.events[0].directSettlementTransfers).toBe(true);
    const directPlan = structuredClone(f.canonical.state.events[0].transfers);
    await f.offline(1-actor, false);
    for (const [mode, expected] of [['optimized',smartPlan], ['direct',directPlan], ['optimized',smartPlan]]) {
      await choose(mode);
      await expect.poll(() => f.canonical.state.events[0].transfers).toEqual(expected);
      for (let i = 0; i < 2; i++) {
        await expect.poll(() => f.pages[i].evaluate(spaceId => JSON.parse(localStorage.getItem(
          `settle-friends-state:${spaceId}`))?.events?.[0]?.transfers, f.personal[i].id)).toEqual(expected);
        await f.reloadClient(i);
        await f.pages[i].locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first().click();
        await f.pages[i].locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
        await expect(rows(f.pages[i])).toHaveCount(expected.length);
        // The explanation also contains each participant's total 2,462 balance.
        // Assert the actual amount to transfer, not hidden explanation text.
        const amounts = rows(f.pages[i]).locator('.transfer-amount > .amount');
        await expect(amounts).toHaveCount(expected.length);
        for (const transfer of expected) {
          const row = f.pages[i].locator(`.settlement-transfer-board .transfer-row[data-transfer-id="${transfer.id}"]`);
          await expect(row).toHaveCount(1);
          await expect(row).toHaveAttribute('data-transfer-from', transfer.fromParticipantId);
          await expect(row).toHaveAttribute('data-transfer-to', transfer.toParticipantId);
          await expect(row.locator('.transfer-amount > .amount')).toContainText((transfer.amount / 100)
            .toLocaleString('en-US', {minimumFractionDigits:2, maximumFractionDigits:2}));
        }
        if (mode === 'optimized') {
          await expect(amounts.filter({hasText:'998.00'})).toHaveCount(1);
          await expect(amounts.filter({hasText:'2,462.00'})).toHaveCount(0);
        }
        await expect(f.pages[i].getByText(/נשמר במכשיר|ממתין לסנכרון/)).toHaveCount(0);
      }
      expect(f.canonical.state.events[0].settlementPlans.smart.transfers).toEqual(smartPlan);
      expect(f.canonical.state.events[0].settlementPlans.direct.transfers).toEqual(directPlan);
    }
    expect(f.errors).toEqual([]);
    expect(f.unexpectedWrites).toEqual([]);
  } finally {await f.close();}
});

test('reordered wire keys preserve remembered reverse plans and the paid 998 receipt across offline Android and iPhone reloads', async ({}, testInfo) => {
  const f = await fixture(testInfo, {withReversePaymentPlan:true});
  const [manager] = f.pages, initial = structuredClone(f.canonical.state.events[0]);
  const assertRemembered = async (page, index) => {
    await expect.poll(() => page.evaluate(async ({spaceId, eventId}) => {
      const {restoreRememberedSettlementPlan} = await import('/src/domain/settlementPlanMemory.mjs');
      const state = JSON.parse(localStorage.getItem(`settle-friends-state:${spaceId}`));
      const event = state?.events?.find(event => event.id === eventId);
      if (!event) return null;
      return [false, true].map(direct => restoreRememberedSettlementPlan(event, state.participants, direct)?.transfers ?? null);
    }, {spaceId:f.personal[index].id, eventId})).toEqual([initial.transfers, initial.transfers]);
  };
  try {
    for (let i = 0; i < 2; i++) await assertRemembered(f.pages[i], i);
    await f.offline(1, true);
    for (const mode of ['optimized', 'direct', 'optimized']) {
      await manager.locator('[data-action="open-event-settings"]').first().click();
      await manager.locator('[data-settings-section="repayment"]').click();
      await manager.locator(`[data-action="set-event-repayment-mode"][data-repayment-mode="${mode}"]`).click();
      await expect.poll(() => f.canonical.state.events[0].directSettlementTransfers).toBe(mode === 'direct');
      await manager.locator('[data-action="event-settings-back"]').click();
      await manager.locator('[data-action="close-event-dialog"]').click();
      await f.offline(1, false);
      for (let i = 0; i < 2; i++) {
        await expect.poll(() => f.pages[i].evaluate(spaceId => JSON.parse(localStorage.getItem(
          `settle-friends-state:${spaceId}`))?.events?.[0]?.directSettlementTransfers, f.personal[i].id)).toBe(mode === 'direct');
        await f.reloadClient(i);
        await f.pages[i].locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first().click();
        await f.pages[i].locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
        await assertRemembered(f.pages[i], i);
        const pending = initial.transfers.find(t => t.status === 'pending');
        const row = f.pages[i].locator(`.settlement-transfer-board .transfer-row[data-transfer-id="${pending.id}"]`);
        await expect(row.locator('.transfer-amount > .amount')).toContainText('1,198.00');
        await expect(f.pages[i].getByText(/נשמר במכשיר|ממתין לסנכרון/)).toHaveCount(0);
      }
      expect(f.canonical.state.events[0].transfers).toEqual(initial.transfers);
      expect(f.canonical.state.events[0].expenses).toEqual(initial.expenses);
      expect(f.canonical.state.events[0].transferStatusUpdates).toEqual(initial.transferStatusUpdates);
    }
    expect(f.writes.length).toBeGreaterThanOrEqual(3);
    for (const write of f.writes) expect(write.event.transfers).toEqual(initial.transfers);
    expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
  } finally {await f.close();}
});

test('settings changed by the owner reach the other account', async ({}, testInfo) => {
  const f=await fixture(testInfo,{withExpense:true}), [a,b]=f.pages, timings=[];
  const receive=async(field,value,started)=>{
    await expect.poll(()=>b.evaluate(({spaceId,field})=>JSON.parse(localStorage.getItem(`settle-friends-state:${spaceId}`))?.events?.[0]?.[field],
      {spaceId:f.personal[1].id,field}),{timeout:5000}).toBe(value);
    expect(f.canonical.state.events[0][field]).toBe(value);
    timings.push({field,milliseconds:Math.round(performance.now()-started)});
  };
  try {
    await a.locator('[data-action="open-event-settings"]').first().click();
    for(const [section,selector,field,value] of [
      ['management','[data-action="set-event-management-mode"][data-management-mode="centralized"]','adminsCanEditOnly',true],
      ['repayment','[data-action="set-event-repayment-mode"][data-repayment-mode="direct"]','directSettlementTransfers',true],
      ['rounding','[data-action="set-event-rounding-mode"][data-rounding-mode="rounded"]','roundSettlementTransfers',true]
    ]) {
      await a.locator(`[data-settings-section="${section}"]`).click();
      const started=performance.now(); await a.locator(selector).click();
      await receive(field,value,started);
      await a.locator('[data-action="event-settings-back"]').click();
    }
    await a.locator('[data-settings-section="currency"]').click();
    await a.locator('[data-choice-select-action="event-currency"]').click();
    await a.locator('.app-choice-option[data-choice-value="USD"]').click();
    const started=performance.now();
    await a.locator('[data-action="confirm-important-action"]').click();
    await receive('currency','USD',started);
    await expect(b.locator('.expense-row')).toContainText('$');
    expect(f.canonical.state.events[0].expenses[0].total).toBe(12000);
    expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
    console.log(JSON.stringify({kind:'two-browser-settings-sync',timings,expenseAmountPreserved:true}));
  } finally {await f.close();}
});

test('Android expense UI reaches iPhone and event closure reaches the member', async ({}, testInfo) => {
  const f = await fixture(testInfo), [a,b] = f.pages, timings=[];
  try {
    await a.locator(`[data-action="show-expense-form"][data-event-id="${eventId}"]`).first().click();
    await a.locator('[data-action="expense-total"]').fill('120');
    await a.locator('[data-action="expense-step-next"]').click();
    await a.locator('[data-action="expense-name"]').fill('ארוחה בשני מכשירים');
    for (let i=0; i<3; i++) await a.locator('[data-action="expense-step-next"]').click();
    let started = performance.now(); await a.locator('[data-action="save-expense"]').click();
    await expect(b.locator('.expense-row')).toContainText('ארוחה בשני מכשירים', {timeout: 5000});
    timings.push({name:'android-expense-save-to-iphone', milliseconds:Math.round(performance.now()-started)});
    expect(f.canonical.state.events[0].expenses).toHaveLength(1);
    expect(f.canonical.state.events[0].expenses[0].total).toBe(12000);
    await a.locator(`[data-action="settle"][data-event-id="${eventId}"]`).first().click();
    await a.locator('[data-action="close-event"]').first().click();
    started=performance.now(); await a.locator('[data-action="confirm-close-event"]').click();
    await expect.poll(() => b.evaluate(spaceId => JSON.parse(localStorage.getItem(`settle-friends-state:${spaceId}`))?.events?.[0]?.locked,
      f.personal[1].id), {timeout:5000}).toBe(true);
    timings.push({name:'android-close-event-to-iphone-state', milliseconds:Math.round(performance.now()-started)});
    expect(f.canonical.state.events[0].locked).toBe(true);
    expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
    for(let i=0;i<2;i++) await f.pages[i].screenshot({path:testInfo.outputPath(`expense-final-${i}.png`)});
  } finally {
    console.log(JSON.stringify({kind:'two-browser-ui-synthetic-backend', timings, errors:f.errors, unexpectedWrites:f.unexpectedWrites}));
    await f.close();
  }
});

for (const author of [0, 1]) {
 for (const scenario of ['retry', 'open published', 'peer edit', 'peer delete']) {
  test(`restarting before a new note receipt cannot publish a duplicate on ${author ? 'iPhone' : 'Android'}: ${scenario}`, async ({}, testInfo) => {
    const f = await fixture(testInfo), a = f.pages[author], b = f.pages[1 - author];
    const hold = f.holdNextNoteReceipt(author);
    try {
      for (const page of f.pages) await page.locator('[data-action="open-event-notes"]').click();
      await newNote(a, 'פתק בזמן רענון', 'תוכן שנשלח לפני האישור');
      await saveNote(a);
      await expect.poll(() => hold.arrived).toBe(true);
      const id = f.canonical.state.events[0].notes[0].id;
      await expect(a.locator('.event-note-modal')).toBeVisible();
      if (scenario.startsWith('peer')) {
        await expect(noteCard(b,id)).toBeVisible();
        await noteCard(b,id).click();
        if (scenario === 'peer edit') {
          await b.locator('[data-action="event-note-body"]').fill('עריכה במכשיר השני');
          await saveNote(b);
          await expect.poll(() => f.canonical.state.events[0].notes[0]?.body).toBe('עריכה במכשיר השני');
        } else {
          await b.locator('[data-action="request-delete-event-note"]').click();
          await b.locator('[data-action="confirm-important-action"]').click();
          await expect.poll(() => f.canonical.state.events[0].deletedNotes.some(note => note.id === id)).toBe(true);
        }
      }
      // The server committed, but this page never receives its acknowledgement.
      await f.reloadClient(author);
      hold.release();
      await expect(a.locator('[data-screen-kind="home"]')).toBeVisible();
      await a.locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first().click();
      await a.locator('[data-action="open-event-notes"]').click();
      await (scenario === 'open published' ? noteCard(a,id) : a.locator('[data-action="new-event-note"]')).click();
      await expect(a.locator('[data-action="event-note-body"]')).toHaveValue('תוכן שנשלח לפני האישור');
      await a.locator('[data-action="event-note-body"]').fill('תוכן אחרי שחזור');
      const writesBeforeRetry = f.writes.length;
      await saveNote(a);
      if (scenario.startsWith('peer')) {
        await expect(a.locator('.event-note-modal')).toBeVisible();
        await expect(a.locator('.event-note-modal')).toContainText(scenario === 'peer delete' ? 'נמחק במכשיר אחר' : 'אותו שדה בפתק השתנה');
        await expect(a.locator('[data-action="event-note-body"]')).toHaveValue('תוכן אחרי שחזור');
        expect(f.canonical.state.events[0].notes.map(note => ({id:note.id,body:note.body})))
          .toEqual(scenario === 'peer delete' ? [] : [{id,body:'עריכה במכשיר השני'}]);
        expect(f.writes.slice(writesBeforeRetry).every(write => !write.event.notes.some(note => note.body === 'תוכן אחרי שחזור'))).toBe(true);
        expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
        return;
      }
      await expect(a.locator('.event-note-modal')).toHaveCount(0);
      await expect.poll(() => f.canonical.state.events[0].notes.map(note => ({id:note.id,body:note.body})))
        .toEqual([{id,body:'תוכן אחרי שחזור'}]);
      await expect(noteCard(b,id)).toContainText('תוכן אחרי שחזור');
      expect(f.writes.every(write => write.event.notes.length <= 1)).toBe(true);
      expect(f.errors).toEqual([]);
      // The receipt race was exercised by the first reload. Let independent
      // background reads finish before this final persistence check reload.
      await a.waitForLoadState('networkidle');
      await f.reloadClient(author);
      await a.locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first().click();
      await a.locator('[data-action="open-event-notes"]').click();
      await a.locator('[data-action="new-event-note"]').click();
      await expect(a.locator('[data-action="event-note-body"]')).toHaveValue('');
      expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
    } finally { hold.release(); await f.close(); }
  });
 }
}

for (const author of [0, 1]) {
 for (const scenario of ['continued typing','peer title','peer body','unchanged rejected']) {
  test(`an existing note can be edited again after restarting before its receipt on ${author ? 'iPhone' : 'Android'}: ${scenario}`, async ({}, testInfo) => {
    const f = await fixture(testInfo), a = f.pages[author], b = f.pages[1-author];
    let hold;
    try {
      for (const page of f.pages) await page.locator('[data-action="open-event-notes"]').click();
      await newNote(a, 'פתק לעריכה חוזרת', 'תוכן מקורי');
      await saveNote(a);
      await expect(a.locator('.event-note-modal')).toHaveCount(0);
      const id = f.canonical.state.events[0].notes[0].id;
      await noteCard(a,id).click();
      await a.locator('[data-action="event-note-body"]').fill('עריכה ראשונה');
      hold = f.holdNextNoteReceipt(author);
      await saveNote(a);
      await expect.poll(() => hold.arrived).toBe(true);
      expect(f.canonical.state.events[0].notes[0].body).toBe('עריכה ראשונה');
      if (scenario.startsWith('peer')) {
        await expect(noteCard(b,id)).toContainText('עריכה ראשונה');
        await noteCard(b,id).click();
        await b.locator(`[data-action="event-note-${scenario === 'peer title' ? 'title' : 'body'}"]`).fill('שינוי במכשיר השני');
        await saveNote(b);
        await expect(b.locator('.event-note-modal')).toHaveCount(0);
      }
      await f.reloadClient(author);
      hold.release();
      await expect(a.locator('[data-screen-kind="home"]')).toBeVisible();
      await a.locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first().click();
      await a.locator('[data-action="open-event-notes"]').click();
      await noteCard(a,id).click();
      await expect(a.locator('[data-action="event-note-body"]')).toHaveValue('עריכה ראשונה');
      if (scenario === 'unchanged rejected') f.failSharedWrites(author,403);
      else await a.locator('[data-action="event-note-body"]').fill('המשך עריכה אחרי רענון');
      await saveNote(a);
      if (scenario === 'peer body' || scenario === 'unchanged rejected') {
        await expect(a.locator('#event-note-error')).toContainText(scenario === 'peer body' ? 'אותו שדה' : 'אין לחשבון הרשאה');
        await expect(a.locator('[data-action="event-note-body"]')).toHaveValue(scenario === 'peer body' ? 'המשך עריכה אחרי רענון' : 'עריכה ראשונה');
        expect(f.canonical.state.events[0].notes[0].body).toBe(scenario === 'peer body' ? 'שינוי במכשיר השני' : 'עריכה ראשונה');
        if (scenario === 'unchanged rejected') {
          expect(f.rejectedSharedWrites.length).toBeGreaterThan(0);
          f.failSharedWrites(author,null);
          await saveNote(a);
          await expect(a.locator('.event-note-modal')).toHaveCount(0);
        }
        expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
        return;
      }
      await expect(a.locator('.event-note-modal')).toHaveCount(0);
      expect(f.canonical.state.events[0].notes.map(note => ({id:note.id,body:note.body})))
        .toEqual([{id,body:'המשך עריכה אחרי רענון'}]);
      await expect(noteCard(b,id)).toContainText('המשך עריכה אחרי רענון');
      if (scenario === 'peer title') expect(f.canonical.state.events[0].notes[0].title).toBe('שינוי במכשיר השני');
      expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
    } finally { hold?.release(); await f.close(); }
  });
 }
}

async function reviewExpenseDraft(page) {
  for (let step = 0; step < 5 && !await page.locator('[data-action="save-expense"]').isVisible(); step++) {
    await page.locator('[data-action="expense-step-next"]').click();
  }
  await expect(page.locator('[data-action="save-expense"]')).toBeVisible();
}

for (const author of [0,1]) for (const restaurant of [false,true]) {
  test(`account link preserves a restarted ${restaurant?'restaurant':'standard'} expense draft on ${author?'iPhone':'Android'}`,async({},testInfo)=>{
    const f=await fixture(testInfo,{withAccountLink:true,withCompetingLinks:true,restaurant});
    const a=f.pages[author],b=f.pages[1-author],guest='guest-existing-person',target=`account-${ids[1-author]}`;
    try {
      // The user's unsaved draft predates the link and survives a closed page.
      await a.evaluate(({owner,eventId,guest,target,restaurant})=>localStorage.setItem(
        `settle-friends-expense-draft:${owner}:${eventId}`,JSON.stringify({version:1,savedAt:Date.now(),draft:{
          eventId,mode:restaurant?'items':'single',name:'טיוטה לפני קישור',total:'12',occurredOn:'2026-09-29',
          payers:[{participantId:guest,amount:'5.25',amountTouched:true},{participantId:target,amount:'6.75',amountTouched:true}],
          sharedByParticipantIds:[owner,guest],
          quickPurpose:'split',quickStage:'payer',quickPayerId:guest,
          quickItems:[{name:'טיוטה לפני קישור',amount:'12',sharedBy:guest}]
        }})),{owner:`account-${ids[author]}`,eventId,guest,target,restaurant});
      await b.locator(`[data-action="open-event-participants"][data-event-id="${eventId}"]`).click();
      await b.locator(`[data-action="open-event-participant-profile"][data-participant-id="${guest}"]`).click();
      await b.locator('[data-action="open-event-participant-link"]').click();
      await b.locator(`[data-action="link-offline-participant-account"][data-target-participant-id="${target}"]`).click();
      await b.locator('[data-action="confirm-important-action"]').click();
      await expect(b.locator('.event-participant-notice.is-account-link-success')).toBeVisible();
      await expect.poll(()=>storedEvent(a,f.personal[author].id).then(event=>event.participantIds.includes(guest))).toBe(false);
      await f.reloadClient(author);
      await expect(a.locator('[data-screen-kind="home"]')).toBeVisible();
      await a.locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first().click();
      await a.locator(`[data-action="show-expense-form"][data-event-id="${eventId}"]`).first().click();
      if(restaurant) await expect(a.locator('[data-action="quick-expense-payer"]')).toHaveValue(target);
      else {
        await a.locator('[data-action="expense-step-next"]').click();
        await a.locator('[data-action="expense-step-next"]').click();
        await expect(a.locator('[data-action="expense-payer-id"][data-index="0"]')).toHaveValue(target);
        await expect(a.locator('[data-action="expense-payer-amount"][data-index="0"]')).toHaveValue('12');
        await reviewExpenseDraft(a);
      }
      await a.locator(`[data-action="${restaurant?'save-quick-expenses':'save-expense'}"]`).click();
      await expect(a.locator('.expense-modal')).toHaveCount(0);
      const saved=()=>f.canonical.state.events[0].expenses.find(expense=>expense.name==='טיוטה לפני קישור');
      await expect.poll(()=>saved()?.payers).toEqual([{participantId:target,amount:1200}]);
      expect(saved().sharedByParticipantIds).toEqual(restaurant?[target]:[`account-${ids[author]}`,target]);
      await expect.poll(()=>storedEvent(b,f.personal[1-author].id).then(event=>event.expenses.find(e=>e.id===saved().id)?.payers))
        .toEqual([{participantId:target,amount:1200}]);
      expect(f.canonical.state.events[0].expenses).toHaveLength(2);
      expect(f.errors).toEqual([]);expect(f.unexpectedWrites).toEqual([]);
    } finally {await f.close();}
  });
}

async function editExpenseName(page, id, name) {
  const row = page.locator(`.expense-row[data-expense-id="${id}"]`);
  await row.locator('.expense-row-actions-menu > summary').click();
  await row.locator('[data-action="edit-expense"]').click();
  await page.locator('[data-action="expense-step-edit"][data-step="name"]').click();
  await page.locator('[data-action="expense-name"]').fill(name);
  await reviewExpenseDraft(page);
}

for (const author of [0, 1]) {
  for (const scenario of ['create', 'edit', 'live peer edit', 'restaurant']) {
    test(`expense recovery prevents duplicate or stale writes on ${author ? 'iPhone' : 'Android'}: ${scenario}`, async ({}, testInfo) => {
      const f = await fixture(testInfo, {withExpense: ['edit','live peer edit'].includes(scenario), restaurant: scenario === 'restaurant'});
      const a = f.pages[author], b = f.pages[1-author];
      let hold;
      try {
        if (scenario === 'live peer edit') {
          await editExpenseName(a, 'seed-expense', 'הטיוטה הראשונה');
          await editExpenseName(b, 'seed-expense', 'הגרסה של המשתתף השני');
          await b.locator('[data-action="save-expense"]').click();
          await expect(b.locator('.expense-modal')).toHaveCount(0);
          await expect.poll(() => f.canonical.state.events[0].expenses[0].name).toBe('הגרסה של המשתתף השני');
          // Background polling pauses while typing. A real network resume
          // refreshes an open editor, which is the stale-save boundary here.
          await a.evaluate(() => window.dispatchEvent(new Event('online')));
          await expect.poll(() => storedEvent(a, f.personal[author].id).then(event => event.expenses[0].name))
            .toBe('הגרסה של המשתתף השני');
          await a.locator('[data-action="save-expense"]').click();
          await expect(a.locator('#expense-form-error')).toContainText('ההוצאה השתנתה');
          expect(f.canonical.state.events[0].expenses[0].name).toBe('הגרסה של המשתתף השני');
        } else {
          if (scenario === 'edit') await editExpenseName(a, 'seed-expense', 'הוצאה לפני רענון');
          else {
            await a.locator(`[data-action="show-expense-form"][data-event-id="${eventId}"]`).first().click();
            if (scenario === 'restaurant') {
              await a.locator('[data-action="restaurant-split-mode"][data-mode="items"]').click();
              await a.locator('[data-action="quick-item-amount"][data-index="0"]').fill('12');
              await a.locator('[data-action="quick-item-add"]').click();
              await a.locator('[data-action="quick-item-amount"][data-index="1"]').fill('4');
              await a.locator('[data-action="restaurant-quick-stage"][data-stage="review"]').click();
              await a.locator('[data-action="restaurant-quick-stage"][data-stage="payer"]').click();
            } else {
              await a.locator('[data-action="expense-total"]').fill('12');
              await a.locator('[data-action="expense-step-next"]').click();
              await a.locator('[data-action="expense-name"]').fill('הוצאה לפני רענון');
              await reviewExpenseDraft(a);
            }
          }
          hold = f.restartBeforeExpenseReceipt(author, expenses => scenario === 'restaurant'
            ? expenses.length === 2 : expenses.some(expense => expense.name === 'הוצאה לפני רענון'));
          await a.locator(`[data-action="${scenario === 'restaurant' ? 'save-quick-expenses' : 'save-expense'}"]`).click();
          await expect.poll(() => Boolean(hold.reloaded)).toBe(true);
          await hold.reloaded;
          hold.release();
          const originalIds = f.canonical.state.events[0].expenses.map(expense => expense.id).sort();
          await expect(a.locator('[data-screen-kind="home"]')).toBeVisible();
          await a.locator(`[data-action="open-event"][data-event-id="${eventId}"]`).first().click();
          if (scenario === 'edit') {
            await editExpenseName(a, 'seed-expense', 'הוצאה אחרי שחזור');
          } else {
            await a.locator(`[data-action="show-expense-form"][data-event-id="${eventId}"]`).first().click();
            await expect(a.locator('.expense-modal')).toContainText('טיוטה');
            if (scenario !== 'restaurant') {
              await a.locator('[data-action="expense-step-next"]').click();
              await expect(a.locator('[data-action="expense-name"]')).toHaveValue('הוצאה לפני רענון');
              await a.locator('[data-action="expense-name"]').fill('הוצאה אחרי שחזור');
              await reviewExpenseDraft(a);
            }
          }
          await a.locator(`[data-action="${scenario === 'restaurant' ? 'save-quick-expenses' : 'save-expense'}"]`).click();
          await expect(a.locator('.expense-modal')).toHaveCount(0);
          await expect.poll(() => f.canonical.state.events[0].expenses.map(expense => expense.id).sort()).toEqual(originalIds);
          if (scenario !== 'restaurant') {
            await expect.poll(() => f.canonical.state.events[0].expenses[0].name).toBe('הוצאה אחרי שחזור');
            await expect(b.locator('.expense-row').filter({hasText:'הוצאה אחרי שחזור'})).toHaveCount(1);
          } else {
            await expect.poll(() => storedEvent(b, f.personal[1-author].id).then(event => event.expenses.length)).toBe(2);
          }
          expect(f.writes.every(write => write.event.expenses.length <= originalIds.length)).toBe(true);
          const drafts = await a.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('settle-friends-expense-draft:')));
          expect(drafts).toEqual([]);
        }
        expect(f.errors).toEqual([]); expect(f.unexpectedWrites).toEqual([]);
      } finally { hold?.release(); await f.close(); }
    });
  }
}

test('a durable outbox survives page restart during a cloud outage and reaches the peer once', async ({}, testInfo) => {
  const f = await fixture(testInfo), [a, b] = f.pages;
  const pending = () => b.evaluate(spaceId =>
    localStorage.getItem(`settle-friends-pending-sync:${spaceId}`), f.personal[1].id);
  try {
    for (const page of f.pages) await page.locator('[data-action="open-event-notes"]').click();
    // Keep the local app shell reachable but fail all synthetic cloud requests.
    // This tests outbox durability, not service-worker/OS cold-start support.
    f.cloudUnavailable(1, true);
    await newNote(b, 'פתק לפני הפעלה מחדש', 'נשמר בזמן תקלה ברשת');
    await saveNote(b);
    await expect(b.locator('.event-note-modal')).toHaveCount(0);
    await expect.poll(pending).not.toBeNull();
    expect(f.canonical.state.events[0].notes).toHaveLength(0);
    await f.reloadClient(1);
    await expect(b.locator('#app .screen')).toBeVisible();
    await expect.poll(pending).not.toBeNull();
    expect(f.canonical.state.events[0].notes).toHaveLength(0);
    const started = performance.now();
    f.cloudUnavailable(1, false);
    await b.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(a.getByText('פתק לפני הפעלה מחדש', {exact: true})).toBeVisible({timeout: 8000});
    await expect.poll(pending).toBeNull();
    expect(f.canonical.state.events[0].notes).toHaveLength(1);
    expect(f.canonical.state.events[0].notes[0].body).toBe('נשמר בזמן תקלה ברשת');
    expect(f.errors).toEqual([]);
    expect(f.unexpectedWrites).toEqual([]);
    console.log(JSON.stringify({kind:'two-browser-outbox-restart',recoveredMs:Math.round(performance.now()-started),notes:1}));
  } finally {
    await f.close();
  }
});
