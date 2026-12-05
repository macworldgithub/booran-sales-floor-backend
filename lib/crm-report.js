const { createHash } = require('node:crypto');
const { ObjectId } = require('mongodb');
const { route, fail } = require('./workflow-route');
const { isManager, canAccessSite } = require('./roles');
const { serializeLead, string } = require('./records');
const { prospectPreviews } = require('./prospect-preview');
const { reference } = require('./lead-allocation');
const { dayKey, shiftDay, isActiveLead } = require('./followup-policy');
const { calendarDay, periodWindow } = require('./pulse');
const { readReportDocuments } = require('./report-reads');
const { inboundReleaseAt, inboundHoldQuery } = require('./inbound-lead-workday');
const { createDashboardCache, dashboardRequestScope, dashboardMode, noteDashboardView } = require('./dashboard-cache');
const hash = value => createHash('sha256').update(value).digest('hex');
const at = value => value ? +new Date(value) : NaN;
const iso = value => Number.isFinite(value) ? new Date(value).toISOString() : null;
const sent = row => row.direction !== 'inbound' && !['trade-in-automation','system'].includes(row.user_id) && ['queued','accepted','sent','delivered','success'].includes(row.status);
const contactKinds = new Set(['call','call_connected','call_attempt','sms_sent','email_sent','customer_reply','email_reply']);
const connected = event => event.kind === 'call_connected' || event.kind === 'customer_reply' || event.kind === 'email_reply' || event.kind === 'call' && ['connected','successful'].includes(event.outcome);
const ratio = (numerator, denominator) => ({ numerator, denominator, value: denominator ? Math.round(numerator / denominator * 1000) / 10 : null });
const median = values => values.length ? (values.sort((a,b)=>a-b)[Math.floor((values.length-1)/2)] + values[Math.ceil((values.length-1)/2)]) / 2 : null;
const isLeadOver60Days = (lead, origin = NaN, now = new Date()) => {
  const origins = [origin, lead?.created_at, lead?.source_created_at, lead?.createdAt].map(at).filter(Number.isFinite);
  if (!origins.length) {
    if (lead?._id && typeof lead._id.getTimestamp === 'function') {
      origins.push(+lead._id.getTimestamp());
    } else if (typeof lead?._id === 'string' && /^[a-f0-9]{24}$/i.test(lead._id)) {
      origins.push(parseInt(lead._id.slice(0, 8), 16) * 1000);
    }
  }
  const earliest = origins.length ? Math.min(...origins) : NaN;
  return Number.isFinite(earliest) && (+now - earliest) > 60 * 86400000;
};
const active = (lead, origin = NaN, now = new Date()) => !isLeadOver60Days(lead, origin, now) && isActiveLead(lead) && (lead.source_active ?? lead.sms_campaign?.active) !== false && !lead.merged_into;
const makeId = value => { if (typeof value !== 'string' || !/^[a-f0-9]{24}$/i.test(value)) fail(400,'Invalid record ID.'); return new ObjectId(value); };
const limits = { leads: 50000, messages: 200000, appointments: 50000, deals: 50000, message_media: 50000 };
const caches = createDashboardCache({ refreshAfter: 24000, liveAge: 15000, limit: 5, project: ({report})=>({report}) });
const hourFormat = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Melbourne', hour: '2-digit', hourCycle: 'h23' });
const reportLeadProjection=Object.fromEntries(['_id','deal_id','customer_name','customer_phone','customer_email','dealership_name','owner_id','owner_name','vehicle_make','vehicle_model','vehicle_type','vehicle_category','status','source','created_at','createdAt','source_created_at','sales_floor_received_at','sold_at','first_contact_at','last_activity_at','source_active','sms_campaign.active','next_action','loss_review.status','next_action_review.status','trade_in','tradeIn','process_revision','crm_contacts','crm_signals','crm_actions','crm_handled','crm_intervention','stage_history','engagement_events','engagement_assessment.state'].map(name=>[name,1]));
const reportDiary={ $filter:{input:{$ifNull:['$diary_entries',[]]},as:'entry',cond:{$in:['$$entry.kind',[...contactKinds]]}} };
const contactDiary={ $map:{input:reportDiary,as:'entry',in:{kind:'$$entry.kind',date:'$$entry.date',outcome:'$$entry.outcome'}} };
function reportWindow(query, now = new Date()) {
  let from, to;
  if (query.from || query.to) {
    if (!query.from || !query.to) fail(400,'Choose both reporting dates.');
    from = calendarDay(query.from).$gte; to = calendarDay(query.to).$lt;
  } else if (query.date) {
    const range = calendarDay(query.date); from=range.$gte; to=range.$lt;
  } else ({from,to}=periodWindow(['today','week','month'].includes(query.period)?query.period:'today',now));
  const days = Math.round((Date.parse(shiftDay(dayKey(new Date(at(to)-1)),1)+'T12:00:00Z')-Date.parse(dayKey(from)+'T12:00:00Z'))/86400000);
  if (at(from)>=at(to) || days<1 || days>90 || at(from)>+now) fail(400,'Choose a reporting period of 1–90 days starting no later than today.');
  const previousFrom=calendarDay(shiftDay(dayKey(from),-days)).$gte;
  return {from,to,previousFrom,days,asOf:iso(Math.min(+now,at(to))),timezone:'Australia/Melbourne'};
}
function evidence(lead, messages, appointments, deals, media, end) {
  const origin=leadOrigin(lead);
  messages=[...new Map(messages.map(row=>[(row.direction||'outbound')+':'+(row.provider_message_id||row._id),row])).values()];
  const events=[...(lead.crm_contacts || []),...(lead.diary_entries || []).filter(row=>contactKinds.has(row.kind)).map(row=>({...row,at:row.date}))];
  const valid = value => Number.isFinite(at(value)) && at(value)>=origin && at(value)<=end;
  const attempts=events.filter(row=>valid(row.at) && contactKinds.has(row.kind)).map(row=>at(row.at));
  // A legacy first_contact_at is an attempt, never proof of a successful contact.
  if (valid(lead.first_contact_at)) attempts.push(at(lead.first_contact_at));
  for (const message of messages) if (sent(message) && valid(message.created_at)) attempts.push(at(message.created_at));
  const successful=events.filter(row=>connected(row) && valid(row.at)).map(row=>at(row.at));
  for (const message of messages) if (message.direction==='inbound' && message.event_type !== 'unsubscribe' && valid(message.created_at) && (message.original_message_id || message.original_custom_ref || messages.some(out=>sent(out) && at(out.created_at)<=at(message.created_at)))) successful.push(at(message.created_at));
  const sales=deals.filter(row=>row.status==='completed' && valid(row.completed_at));
  const booked=appointments.filter(row=>['Test Drive','Showroom Visit','Walk-in'].includes(row.type) && valid(row.createdAt || row.when));
  const shows=booked.filter(row=>['Completed','Shown'].includes(row.status) && valid(row.shown_at || row.when));
  const showIds=new Set(shows.map(row=>String(row._id)));
  const saleFromShow=sales.some(row=>showIds.has(String(row.appointment_id)));
  const latestContact=Math.max(...attempts,...successful);
  const mediaByToken=new Map(media.filter(row=>row.status==='ready' && row.visibility!=='private').map(row=>[row.share_token,row]));
  const videoMessages=messages.filter(row=>sent(row) && valid(row.created_at) && ((row.attachments || []).some(file=>file.content_type?.startsWith('video/')) ||
    [...mediaByToken].some(([token,file])=>token && file.content_type?.startsWith('video/') && String(row.body || '').includes('/media/'+token))));
  return {origin,firstAttempt:Math.min(...attempts),latestContact,contacted:successful.length>0,booked,shows,sales,saleFromShow,videoMessages};
}
function leadOrigin(lead) {
  const release=inboundReleaseAt(lead);
  if(release!==null)return release;
  const origins=[lead.created_at,lead.source_created_at,lead.createdAt].map(at).filter(Number.isFinite);
  return origins.length?Math.min(...origins):NaN;
}
function priority(lead, ev, now, settings) {
  const flags=lead.crm_signals || {}, reasons=[], intent=[];
  const internet=!/walk[ -]?in|service|referral/i.test(lead.source || '');
  if (isLeadOver60Days(lead, ev?.origin, now)) {
    const key = hash(JSON.stringify([String(lead._id), 'inactive', lead.status]));
    return {
      state: 'inactive',
      reasons: [],
      intent: [],
      score: 0,
      suggestedNext: '',
      key,
      handled: true,
      firstResponse: {
        targetMinutes: settings.firstResponseMinutes || 15,
        internetGoalMinutes: internet ? 5 : null,
        breached: false,
        dueAt: null,
        ageMinutes: Number.isFinite(ev?.origin) ? Math.max(0, Math.floor((+now - ev.origin) / 60000)) : null
      },
      lastContactAt: iso(ev?.latestContact),
      minutesSinceContact: Number.isFinite(ev?.latestContact) ? Math.max(0, Math.floor((+now - ev.latestContact) / 60000)) : null
    };
  }
  if (Number.isSafeInteger(flags.deposit_cents) && Number.isSafeInteger(flags.required_deposit_cents) && flags.deposit_cents<flags.required_deposit_cents) reasons.push({key:'payment_mismatch',text:'Deposit is below the required amount',next:'Confirm the outstanding deposit and payment arrangements.',weight:100});
  if (Number.isSafeInteger(flags.finance_approved_cents) && Number.isSafeInteger(flags.opportunity_value_cents) && flags.finance_approved_cents<flags.opportunity_value_cents) reasons.push({key:'finance_shortfall',text:'Finance approval is below the agreed vehicle value',next:'Discuss the finance shortfall and available options.',weight:95});
  const slaDue=ev.origin+(settings.firstResponseMinutes || 15)*60000;
  const uncontacted=!Number.isFinite(ev.firstAttempt);
  const breach=uncontacted && !ev.contacted && Number.isFinite(ev.origin) && +now>slaDue;
  if (breach) reasons.push({key:'first_response_sla',text:'First response SLA breached',next:'Call the customer now; record the outcome or send a personal SMS.',weight:90});
  const due=at(lead.next_action?.due_at);
  if (lead.next_action?.status==='open' && due<+now && lead.next_action_review?.status!=='pending' && lead.loss_review?.status!=='pending') reasons.push({key:'followup_overdue',text:'Scheduled follow-up is overdue',next:lead.next_action.title || 'Complete the promised follow-up and record the outcome.',weight:85});
  if (Number.isFinite(ev.latestContact) && +now-ev.latestContact>(settings.followUpHours || 72)*3600000 && !(lead.next_action?.status==='open' && due>+now) && !ev.booked.some(row=>['Booked','Confirmed'].includes(row.status) && at(row.when)>+now)) reasons.push({key:'stalled',text:'No recent customer contact',next:'Reconnect with the customer and agree on a next step.',weight:65});
  if (lead.engagement_assessment?.state==='losing') reasons.push({key:'losing',text:'Customer engagement indicates risk of loss',next:'Review the recent responses and address the customer’s concerns.',weight:70});
  const signals=(lead.engagement_events || []).filter(row=>at(row.at)<=+now && at(row.at)>=+now-14*86400000);
  if (flags.finance_started || signals.some(row=>['finance_requested','finance_started'].includes(row.type))) intent.push('Finance started');
  if (flags.trade_in || lead.trade_in || lead.tradeIn || signals.some(row=>row.type==='trade_in')) intent.push('Trade-in interest');
  if (signals.filter(row=>['vehicle_view','vdp_view'].includes(row.type)).length>=2) intent.push('Repeated vehicle views');
  if (lead.engagement_assessment?.state==='buying') intent.push('Strong customer engagement');
  if (ev.booked.some(row=>['Booked','Confirmed'].includes(row.status) && at(row.when)>=+now)) intent.push('Upcoming appointment');
  reasons.sort((a,b)=>b.weight-a.weight);
  const state=reasons.length?'at_risk':intent.length?'opportunities':'in_play';
  const key=hash(JSON.stringify([String(lead._id),lead.status,ev.latestContact,lead.next_action,flags,reasons.map(row=>row.key),intent]));
  const handled=lead.crm_handled?.key===key && at(lead.crm_handled.until)>+now;
  return {state,reasons,intent,score:reasons[0]?.weight || (intent.length?40+intent.length:10),suggestedNext:reasons[0]?.next || (intent.length?'Call to confirm the customer’s plans and arrange an appointment.':'Agree on the next follow-up with the customer.'),
    key,handled,firstResponse:{targetMinutes:settings.firstResponseMinutes || 15,internetGoalMinutes:internet?5:null,breached:breach,dueAt:iso(slaDue),ageMinutes:Number.isFinite(ev.origin)?Math.max(0,Math.floor((+now-ev.origin)/60000)):null},
    lastContactAt:iso(ev.latestContact),minutesSinceContact:Number.isFinite(ev.latestContact)?Math.max(0,Math.floor((+now-ev.latestContact)/60000)):null};
}
function summarize(rows) {
  const contacted=rows.filter(row=>row.ev.contacted),booked=contacted.filter(row=>row.ev.booked.length),shown=booked.filter(row=>row.ev.shows.length),sold=rows.filter(row=>row.ev.sales.length);
  const response=rows.map(row=>row.ev.firstAttempt-row.ev.origin).filter(Number.isFinite).map(ms=>Math.max(0,ms/60000));
  return {leads:rows.length,contacted:contacted.length,appointments:booked.length,confirmedAppointments:booked.filter(row=>row.ev.booked.some(appt=>appt.confirmed || appt.status==='Confirmed')).length,shows:shown.length,sales:sold.length,
    firstResponse:{medianMinutes:median(response),samples:response.length,internetUnder5:ratio(rows.filter(row=>!/walk[ -]?in|service|referral/i.test(row.lead.source || '') && Number.isFinite(row.ev.firstAttempt) && row.ev.firstAttempt-row.ev.origin<300000).length,rows.filter(row=>!/walk[ -]?in|service|referral/i.test(row.lead.source || '')).length)},
    contactRate:ratio(contacted.length,rows.length),appointmentRate:ratio(booked.length,contacted.length),showRate:ratio(shown.length,booked.length),
    closeRate:ratio(shown.filter(row=>row.ev.saleFromShow).length,shown.length),conversion:ratio(sold.length,rows.length),
    videosSent:rows.reduce((sum,row)=>sum+row.ev.videoMessages.length,0)};
}
function buildReport(data, window, settings={}, now=new Date()) {
  const group=(rows,key)=>{const out=new Map();for(const row of rows){const value=key(row);if(!out.has(value))out.set(value,[]);out.get(value).push(row);}return out;};
  const messages=group(data.messages,row=>row.lead_id),appointments=group(data.appointments,row=>String(row.leadId)),deals=group(data.deals,row=>row.lead_id),media=group(data.media,row=>row.lead_id);
  const withOutcome=(lead,ev,cutoff)=>{
    if(lead.status==='sold'&&!ev.sales.length){const edited=lead.booran_edited_fields?.includes('sold_at')&&lead.sold_at?[lead.sold_at]:[];const known=(edited.length?edited:[lead.sold_at,...(lead.stage_history||[]).filter(event=>event.to==='sold').map(event=>event.at)]).map(at).filter(Number.isFinite);const soldAt=known.length?Math.min(...known):cutoff>=+now?+now:NaN;if(Number.isFinite(soldAt)&&soldAt>=ev.origin&&soldAt<=cutoff)ev.sales.push({_id:'lead-status:'+lead._id,lead_id:String(lead._id),status:'completed',completed_at:iso(soldAt),source:'lead_status'});}return ev;
  };
  const all=data.leads.map(lead=>{const id=String(lead._id),ev=evidence(lead,messages.get(id)||[],appointments.get(id)||appointments.get(lead.deal_id)||[],deals.get(id)||[],media.get(id)||[],at(window.asOf));withOutcome(lead,ev,at(window.asOf));return {lead,ev,...priority(lead,ev,now,settings)};});
  const cohort=all.filter(row=>row.ev.origin>=at(window.from) && row.ev.origin<at(window.to));
  const previous=all.filter(row=>row.ev.origin>=at(window.previousFrom) && row.ev.origin<at(window.from)).map(row=>({...row,ev:evidence(row.lead,messages.get(String(row.lead._id))||[],appointments.get(String(row.lead._id))||[],deals.get(String(row.lead._id))||[],media.get(String(row.lead._id))||[],at(window.from)-1)}));
  const live=all.filter(row=>active(row.lead,row.ev.origin,now));
  const current=summarize(cohort),prior=summarize(previous.map(row=>({...row,ev:withOutcome(row.lead,row.ev,at(window.from)-1)})));
  const segment=key=>[...group(cohort,key)].map(([name,rows])=>({name,...summarize(rows)})).sort((a,b)=>b.leads-a.leads || a.name.localeCompare(b.name));
  const stages=['opportunities','at_risk','in_play','sold'].map(stage=>{
    const rows=stage==='sold'?cohort.filter(row=>row.ev.sales.length):live.filter(row=>row.state===stage);
    const priced=rows.map(row=>{
      const candidates=(deals.get(String(row.lead._id))||[]).filter(deal=>deal.status===(stage==='sold'?'completed':'registered'));
      if(candidates.some(deal=>Number.isSafeInteger(deal.sale_price_cents)))return candidates.reduce((sum,deal)=>sum+(Number.isSafeInteger(deal.sale_price_cents)?deal.sale_price_cents:0),0);
      return Number.isSafeInteger(row.lead.crm_signals?.opportunity_value_cents)?row.lead.crm_signals.opportunity_value_cents:null;
    });
    return {stage,count:rows.length,valueCents:priced.filter(value=>value!==null).reduce((a,b)=>a+b,0),valuedLeads:priced.filter(value=>value!==null).length};
  });
  const daily=[], cohortByDay=group(cohort,row=>dayKey(row.ev.origin)), firstDay=dayKey(window.from);
  for(let i=0;i<window.days;i++){const date=shiftDay(firstDay,i),end=Math.min(at(calendarDay(date).$lt)-1,at(window.asOf));if(end<at(window.from))break;
    const rows=(cohortByDay.get(date)||[]).map(row=>({...row,ev:evidence(row.lead,messages.get(String(row.lead._id))||[],appointments.get(String(row.lead._id))||[],deals.get(String(row.lead._id))||[],media.get(String(row.lead._id))||[],end)}));
    daily.push({date,...summarize(rows.map(row=>({...row,ev:withOutcome(row.lead,row.ev,end)})))});
  }
  const scopedMessages=data.messages.filter(row=>at(row.created_at)>=at(window.from) && at(row.created_at)<at(window.to));
  const sentVideos=all.flatMap(row=>row.ev.videoMessages).filter(row=>at(row.created_at)>=at(window.from) && at(row.created_at)<at(window.to));
  const sentMedia=new Map();for(const row of sentVideos){for(const file of row.attachments || [])if(file.content_type?.startsWith('video/'))sentMedia.set(String(file.id),row);for(const file of media.get(row.lead_id)||[])if(file.share_token && file.status==='ready' && file.visibility!=='private' && String(row.body||'').includes('/media/'+file.share_token))sentMedia.set(String(file._id),row);}
  const watched=new Set((data.mediaEvents || []).filter(row=>sentMedia.has(row.media_id) && row.event==='view' && at(row.created_at)>=at(window.from) && at(row.created_at)<at(window.to)).map(row=>row.media_id)).size;
  const report={window,computedAt:now.toISOString(),settings:{firstResponseMinutes:settings.firstResponseMinutes || 15,followUpHours:settings.followUpHours || 72,conversionTarget:settings.conversionTarget || 15,monthlyTarget:settings.monthlyTarget || 10},
    metrics:current,previous:prior,daily,stages,
    operations:{active:live.length,unactioned:live.filter(row=>!Number.isFinite(row.ev.firstAttempt) && !row.ev.contacted).length,overdue:live.filter(row=>row.firstResponse.breached || row.reasons.some(r=>r.key==='followup_overdue')).length,
      opportunities:stages[0].count,atRisk:stages[1].count,inPlay:stages[2].count,handled:live.filter(row=>row.handled).length,
      stepIns7d:all.reduce((sum,row)=>sum+(row.lead.crm_actions || []).filter(event=>event.action==='step_in' && at(event.at)>=+now-7*86400000 && at(event.at)<=+now).length,0)},
    engagement:{videoMessages:sentVideos.length,videoViewRate:ratio(watched,sentMedia.size),emailOpenRate:null,websiteSignalsAvailable:all.some(row=>(row.lead.engagement_events || []).some(event=>['vehicle_view','vdp_view','site_visit'].includes(event.type))),
      deliveredMessages:scopedMessages.filter(row=>row.direction!=='inbound' && row.status==='delivered').length},
    segments:{source:segment(row=>row.lead.source || 'Unknown'),hour:segment(row=>hourFormat.format(row.ev.origin)+':00'),
      salesperson:segment(row=>row.lead.owner_name || 'Unassigned'),vehicleType:segment(row=>row.lead.vehicle_category || row.lead.vehicle_type || 'Unknown')},
    definitions:{cohort:'Conversion metrics use customers created in the selected period, observed through the selected period end. Funnel counts are unique customers; repeat bookings do not inflate rates. Recorded CRM/DMS sold outcomes supplement completed deals. Undated legacy sold outcomes are included only for current reports, never backdated into historical periods. Sales can occur without an appointment, and only explicitly linked attended appointments count toward the close rate.',
      operations:'Priority and pipeline cards show the current active workload. Sold and conversion counts use the selected lead cohort.',
      response:'First response includes recorded call attempts, personal SMS/email and legacy first_contact_at. Notes, imports, automated invitations and assignments are excluded. Successful contact requires a connected call or customer reply.',
      videoViews:'Video view rate is the share of identifiable videos sent during this period with a recorded view during the same period. Email opens and website signals require source telemetry; missing data is not estimated.'},
    dataQuality:{salesFromLeadStatus:cohort.filter(row=>row.ev.sales.some(sale=>sale.source==='lead_status')).length,missingCreationDates:all.filter(row=>!Number.isFinite(row.ev.origin)).length,legacyShows:data.appointments.filter(row=>row.status==='Completed' && !row.shown_at).length,appointmentsWithoutContact:all.filter(row=>!row.ev.contacted && row.ev.booked.length).length,unlinkedSales:data.deals.filter(row=>row.status==='completed' && !row.appointment_id).length}};
  return {report,all,cohort};
}
async function bounded(collection,query,projection,limit,label,batchSize=2000) {
  const rows=await collection.find(query,{projection,batchSize}).limit(limit+1).toArray();
  if(rows.length>limit)fail(503,'The '+label+' report is too large. Narrow the reporting period or salesperson filter.');
  return rows;
}

function reportLeadQuery(window, staff) {
  return {merged_into:{$exists:false},...(staff?{owner_id:staff}:{}),$or:[
    {created_at:{$gte:window.previousFrom,$lt:window.to}},{createdAt:{$gte:window.previousFrom,$lt:window.to}},
    {source_created_at:{$gte:window.previousFrom,$lt:window.to}},
    {created_at:{$gte:new Date(window.previousFrom),$lt:new Date(window.to)}},
    {createdAt:{$gte:new Date(window.previousFrom),$lt:new Date(window.to)}},
    {status:{$in:['new_lead','following_up','returned']},$or:[{source_active:true},{source_active:{$in:[null]},'sms_campaign.active':{$ne:false}}]},
  ]};
}

function reportSettingsSite(req) {
  const requested=req.query.rooftop && !['All Locations','all','South Morang'].includes(req.query.rooftop)?req.query.rooftop:req.user.site;
  return canAccessSite(req.user,requested)?String(requested).toLowerCase():'';
}

function reportSettings(req, raw) {
  const site=reportSettingsSite(req);
  return site?raw.collection('pulse_settings').findOne({_id:site}):null;
}

async function readVisibleReportLeads(db, rows) {
  const ids = rows.map(row => row.lead._id);
  if (!ids.length) return new Map();
  const leads = await db.collection('leads').find({ _id: { $in: ids }, merged_into: { $exists: false } },
    { projection: { ...reportLeadProjection, diary_entries: reportDiary } }).toArray();
  return new Map(leads.map(lead => [String(lead._id), lead]));
}

async function currentPriorityRows(req, database, now = new Date()) {
  const window = reportWindow({ date: dayKey(now) }, now);
  const [db, raw] = await Promise.all([database(req), database()]);
  const projection = { owner_id: 1, status: 1, source_active: 1, 'sms_campaign.active': 1, created_at: 1, createdAt: 1, source_created_at: 1, sales_floor_received_at: 1, dealership_name: 1, source: 1, first_contact_at: 1 };
  const [leads, settings] = await Promise.all([
    bounded(db.collection('leads'), reportLeadQuery(window), projection, limits.leads, 'lead'),
    reportSettings(req, raw),
  ]);
  const target = (settings?.firstResponseMinutes || 15) * 60000;
  const rows = leads.map(lead => ({ lead, origin: leadOrigin(lead) })).filter(({ lead, origin }) => active(lead, origin, now));
  const overdueCandidates = rows.filter(({ lead, origin }) => Number.isFinite(origin) && +now > origin + target &&
    !(at(lead.first_contact_at) >= origin && at(lead.first_contact_at) <= +now));
  async function findOverdue(batch) {
    const [contacts, messages] = await Promise.all([
      db.collection('leads').find({ _id: { $in: batch.map(({ lead }) => lead._id) } }, {
        projection: { 'crm_contacts.kind': 1, 'crm_contacts.at': 1, 'crm_contacts.outcome': 1, diary_entries: contactDiary }, batchSize: 1000,
      }).limit(batch.length).toArray(),
      bounded(db.collection('customer_messages'), { lead_id: { $in: batch.map(({ lead }) => String(lead._id)) }, created_at: { $lte: window.asOf } },
        { lead_id: 1, status: 1, direction: 1, event_type: 1, created_at: 1, user_id: 1, provider_message_id: 1, original_message_id: 1, original_custom_ref: 1 }, limits.messages, 'message'),
    ]);
    const contactByLead = new Map(contacts.map(lead => [String(lead._id), lead]));
    const messagesByLead = new Map();
    for (const message of messages) {
      if (!messagesByLead.has(message.lead_id)) messagesByLead.set(message.lead_id, []);
      messagesByLead.get(message.lead_id).push(message);
    }
    return batch.flatMap(({ lead, origin }) => {
      const id = String(lead._id), contact = contactByLead.get(id);
      const ev = evidence({ ...lead, crm_contacts: contact?.crm_contacts, diary_entries: contact?.diary_entries }, messagesByLead.get(id) || [], [], [], [], +now);
      return Number.isFinite(ev.firstAttempt) || ev.contacted ? [] : [{ lead, firstResponse: {
        dueAt: iso(origin + target), ageMinutes: Math.max(0, Math.floor((+now - origin) / 60000)),
      } }];
    });
  }
  const overdue = [], interval = 1000, width = 3;
  for (let start = 0; start < overdueCandidates.length; start += interval * width) {
    const reads = [];
    for (let offset = start; offset < Math.min(start + interval * width, overdueCandidates.length); offset += interval) {
      reads.push(findOverdue(overdueCandidates.slice(offset, offset + interval)));
    }
    for (const rows of await Promise.all(reads)) overdue.push(...rows);
  }
  const unassigned = rows.filter(({ lead }) => !lead.owner_id).map(({ lead, origin }) => ({ lead, firstResponse: {
    dueAt: iso(origin + target), ageMinutes: Number.isFinite(origin) ? Math.max(0, Math.floor((+now - origin) / 60000)) : null,
  } }));
  return { unassigned, overdue, asOf: now.toISOString() };
}

async function readEvidenceBatch(db, raw, leads, window) {
  const ids = leads.map(row => String(row._id));
  const apptIds = leads.flatMap(row => [String(row._id), row.deal_id].filter(Boolean));
  const videos = bounded(db.collection('message_media'), { lead_id: { $in: ids }, content_type: { $regex: '^video/' } },
    { lead_id: 1, content_type: 1, status: 1, visibility: 1, share_token: 1, last_viewed_at: 1, views: 1 }, limits.message_media, 'video');
  const [messages, appointments, deals, media, mediaEvents] = await Promise.all([
    bounded(db.collection('customer_messages'), { lead_id: { $in: ids }, created_at: { $lte: window.asOf } },
      { lead_id: 1, status: 1, direction: 1, event_type: 1, body: 1, created_at: 1, user_id: 1, provider_message_id: 1, original_message_id: 1, original_custom_ref: 1, attachments: 1 }, limits.messages, 'message'),
    bounded(db.collection('appointments'), { leadId: { $in: apptIds } },
      { leadId: 1, status: 1, type: 1, when: 1, createdAt: 1, confirmed: 1, shown_at: 1, confirmed_at: 1 }, limits.appointments, 'appointment'),
    bounded(db.collection('deals'), { lead_id: { $in: ids } },
      { lead_id: 1, status: 1, createdAt: 1, completed_at: 1, appointment_id: 1, sale_price_cents: 1 }, limits.deals, 'deal'),
    videos,
    videos.then(rows => rows.length ? bounded(raw.collection('media_events'), {
      media_id: { $in: rows.map(row => String(row._id)) }, created_at: { $gte: window.from, $lt: window.to },
    }, { media_id: 1, event: 1, created_at: 1 }, 200000, 'video engagement') : []),
  ]);
  return { messages, appointments, deals, media, mediaEvents };
}

async function readEvidence(db, raw, query, projection, window) {
  const data = { leads: [], messages: [], appointments: [], deals: [], media: [], mediaEvents: [] };
  const batchSize = 500, parallelBatches = 2;
  const collection = db.collection('leads');
  // Preserve the original result order and read independent lead batches concurrently.
  const ids = (await bounded(collection, query, { _id: 1 }, limits.leads, 'lead', 10000)).map(row => row._id);
  async function readBatch(batchIds) {
    const leads = await readReportDocuments(collection, batchIds, projection);
    return leads.length ? { leads, ...await readEvidenceBatch(db, raw, leads, window) } : { leads };
  }
  for (let start = 0; start < ids.length; start += batchSize * parallelBatches) {
    const reads = [];
    for (let offset = start; offset < Math.min(start + batchSize * parallelBatches, ids.length); offset += batchSize) {
      reads.push(readBatch(ids.slice(offset, offset + batchSize)));
    }
    for (const batch of await Promise.all(reads)) {
      for (const [name, rows] of Object.entries(batch)) {
        for (const row of rows) data[name].push(row);
      }
      if (data.messages.length > limits.messages) fail(503, 'Narrow the reporting period or salesperson filter.');
    }
  }
  return data;
}
async function fetchReport(req,database,mode='live') {
  if(req.user.role==='contractor')fail(403,'Sales reporting requires a sales account.');
  const now=new Date(),window=reportWindow(req.query,now),staff=string(req.query.staff,'Salesperson');
  if(staff && (!isManager(req.user)||!/^[a-f0-9]{24}$/i.test(staff)))fail(403,'A manager must select a valid salesperson.');
  const settingsSite=reportSettingsSite(req);
  const filters=[staff,req.query.source,req.query.vehicleType,window.from,window.to,Boolean(inboundHoldQuery(now))];
  const key=JSON.stringify([...dashboardRequestScope(req,settingsSite),...filters]);
  const precomputing=mode==='warm'||mode==='warm-active'||mode==='warm-personal';
  if (['summary','snapshot','refresh'].includes(mode) && !staff && !req.query.source && !req.query.vehicleType && !req.query.from && !req.query.date &&
      (!req.query.period||req.query.period==='today')) noteDashboardView('pulse',req,settingsSite);
  const snapshotId=hash(JSON.stringify([req.user.id,req.user.role,req.user.allowedSites,req.user.site,req.query.rooftop,...filters]));
  return caches.read(key,async startedAt=>{
    const window=reportWindow(req.query,startedAt);
    const [db,raw]=await Promise.all([database(req),database()]),query=reportLeadQuery(window,staff);
    if(req.query.source){const source=string(req.query.source,'Source');query.source=source==='Unknown'?{$in:[null,'']}:source;}
    if(req.query.vehicleType){const kind=string(req.query.vehicleType,'Vehicle type');query.$and=[kind==='Unknown'?{vehicle_type:{$in:[null,'']},vehicle_category:{$in:[null,'']}}:{$or:[{vehicle_type:kind},{vehicle_category:kind}]}];}
    const { crm_contacts, crm_actions, stage_history, engagement_events, ...projection } = reportLeadProjection;
    Object.assign(projection, { 'crm_contacts.kind':1,'crm_contacts.at':1,'crm_contacts.outcome':1,'crm_actions.action':1,'crm_actions.at':1,
      'stage_history.to':1,'stage_history.at':1,'engagement_events.type':1,'engagement_events.at':1,
      diary_entries:contactDiary,
    });
    const [data,settings]=await Promise.all([
      readEvidence(db,raw,query,projection,window),
      reportSettings(req,raw),
    ]);
    const result=buildReport(data,window,settings || {},startedAt);
    if (precomputing) return result;
    const write=raw.collection('crm_report_snapshots').findOneAndUpdate({_id:snapshotId},{$set:{user_id:req.user.id,dealership:req.query.rooftop || req.user.site,window,metrics:result.report.metrics,daily:result.report.daily,computedAt:result.report.computedAt}},{upsert:true});
    if (mode==='snapshot'||mode==='refresh') void write.catch(error=>console.warn('CRM report snapshot write failed:',error.name));
    else await write;
    return result;
  },mode);
}
const filters=new Set(['all','active','unactioned','overdue','opportunities','at_risk','in_play','leads','contacted','appointments','shows','sales','appointment_sales','videos','handled','inactive']);
function drillRows(result,filter,now=new Date()) {
  if(!filters.has(filter))fail(400,'Choose a valid CRM report filter.');
  if(filter==='videos')return result.all.filter(row=>row.ev.videoMessages.some(message=>at(message.created_at)>=at(result.report.window.from) && at(message.created_at)<at(result.report.window.to)));
  if(filter==='appointment_sales')return result.cohort.filter(row=>row.ev.contacted && row.ev.booked.length && row.ev.shows.length && row.ev.saleFromShow);
  if(['leads','contacted','appointments','shows','sales'].includes(filter))return result.cohort.filter(row=>filter==='leads' || filter==='contacted'&&row.ev.contacted || filter==='appointments'&&row.ev.contacted&&row.ev.booked.length || filter==='shows'&&row.ev.contacted&&row.ev.booked.length&&row.ev.shows.length || filter==='sales'&&row.ev.sales.length || filter==='videos'&&row.ev.videoMessages.length);
  if(filter==='inactive')return result.all.filter(row=>!active(row.lead,row.ev.origin,now) || row.state==='inactive');
  return result.all.filter(row=>active(row.lead,row.ev.origin,now) && (filter==='all' || filter==='active' || filter==='unactioned'&&!Number.isFinite(row.ev.firstAttempt)&&!row.ev.contacted || filter==='overdue'&&(row.firstResponse.breached || row.reasons.some(r=>r.key==='followup_overdue')) || filter==='handled'&&row.handled || row.state===filter));
}
function publicRow(row, lead = row.lead) {
  return {lead:serializeLead(lead),state:row.state,reasons:row.reasons,intent:row.intent,score:row.score,suggestedNext:row.suggestedNext,key:row.key,handled:row.handled,firstResponse:row.firstResponse,lastContactAt:row.lastContactAt,minutesSinceContact:row.minutesSinceContact,
    revision:row.lead.process_revision ?? null,intervention:row.lead.crm_intervention || null,signals:row.lead.crm_signals || {},appointments:row.ev.booked.map(item=>({id:String(item._id),when:item.when,status:item.status,confirmed:!!item.confirmed,shownAt:item.shown_at})),deals:row.ev.sales.filter(item=>ObjectId.isValid(String(item._id))).map(item=>({id:String(item._id),appointmentId:item.appointment_id?String(item.appointment_id):null}))};
}
function installCrmReport(router,database,reporting=database) {
  router.get('/crm/report',route(async(req,res)=>res.json({success:true,data:(await fetchReport(req,reporting,dashboardMode(req))).report})));
  router.get('/crm/report/leads',route(async(req,res)=>{
    const filter=req.query.filter || 'all',result=await fetchReport(req,reporting),{page,limit,skip}=require('./query').pageQuery(req.query,'workflow');
    const reportNow=new Date(result.report.computedAt);
    let rows=drillRows(result,filter,reportNow);
    if(req.query.handled!=='true' && ['all','opportunities','at_risk','in_play'].includes(filter))rows=rows.filter(row=>!row.handled);
    const search=String(req.query.search || '').trim().toLowerCase();if(search)rows=rows.filter(row=>[row.lead.customer_name,row.lead.customer_phone,row.lead.vehicle_make,row.lead.vehicle_model].some(value=>String(value||'').toLowerCase().includes(search)));
    rows.sort((a,b)=>b.score-a.score || at(a.lastContactAt || a.lead.created_at)-at(b.lastContactAt || b.lead.created_at) || String(a.lead._id).localeCompare(String(b.lead._id)));
    const pageRows=rows.slice(skip,skip+limit),db=await database(req);
    const [full,previews]=await Promise.all([readVisibleReportLeads(db,pageRows),
      req.query.notesPreview==='true' ? prospectPreviews(db,pageRows.map(row=>String(row.lead._id))) : null]);
    const visible=pageRows.flatMap(row=>full.has(String(row.lead._id))?[publicRow(row,full.get(String(row.lead._id)))]:[]);
    const data=previews ? visible.map(row=>({...row,notesPreview:previews.get(row.lead._id)})) : visible;
    res.json({success:true,data,pagination:{page,limit,total:rows.length,totalPages:Math.ceil(rows.length/limit)}});
  }));
  const context=async req=>{
    if(req.user.role==='contractor')fail(403,'A sales account is required.');
    const db=await database(req),lead=await db.collection('leads').findOne({...reference(req.params.id),merged_into:{$exists:false}});
    if(!lead)fail(404,'Customer not found.');return {db,lead};
  };
  async function mutation(req,res,kind,change) {
    const {db,lead}=await context(req),requestId=req.body.requestId;
    if(typeof requestId!=='string'||!/^[a-f0-9-]{36}$/i.test(requestId))fail(400,'Include a valid action request ID.');
    const fingerprint=hash(JSON.stringify([kind,req.body]));
    const previous=(lead.crm_actions || []).find(row=>row.id===requestId);
    if(previous){if(previous.fingerprint!==fingerprint)fail(409,'This request ID belongs to a different action.');return res.json({success:true,data:serializeLead(lead)});}
    if(req.body.revision!==(lead.process_revision ?? null))fail(409,'The customer changed. Refresh before saving.');
    const now=new Date().toISOString(),update=await change(lead,now);
    const action={id:requestId,action:kind,at:now,by:req.user.id,by_name:req.user.name,fingerprint};
    update.$push={...update.$push,crm_actions:action,diary_entries:{kind:'crm_'+kind,author:req.user.name,author_id:req.user.id,author_role:req.user.role,date:now,note:update.note}};
    delete update.note;update.$set={...update.$set,updatedAt:new Date()};update.$inc={process_revision:1};
    const row=await db.collection('leads').findOneAndUpdate({_id:lead._id,process_revision:lead.process_revision ?? null,'crm_actions.id':{$ne:requestId}},update,{returnDocument:'after'});
    if(!row)fail(409,'The customer changed. Refresh before saving.');
    caches.invalidate();
    if(kind==='step_in')await require('./crm-updates').notify(await database(),row,'manager_intervention',requestId);
    res.json({success:true,data:serializeLead(row)});
  }
  router.post('/crm/leads/:id/contact',route(async(req,res)=>mutation(req,res,'contact',(lead,now)=>{
    if(!['connected','no_answer','voicemail','sent','replied'].includes(req.body.outcome)||!['call','email'].includes(req.body.channel))fail(400,'Choose a valid contact channel and outcome.');
    if(req.body.channel==='call'&&!['connected','no_answer','voicemail'].includes(req.body.outcome) || req.body.channel==='email'&&!['sent','replied'].includes(req.body.outcome))fail(400,'Choose an outcome for this contact channel.');
    const note=string(req.body.notes,'Contact notes',{required:true,max:2000});
    const kind=req.body.channel==='call'?'call':req.body.outcome==='replied'?'email_reply':'email_sent';
    return {$set:{last_activity_at:now,last_activity_by:req.user.id},$push:{crm_contacts:{id:req.body.requestId,kind,outcome:req.body.outcome,at:now,by:req.user.id,notes:note}},note:req.body.channel+' · '+req.body.outcome+': '+note};
  })));
  router.post('/crm/leads/:id/handled',route(async(req,res)=>mutation(req,res,'handled',(lead,now)=>{
    const note=string(req.body.notes,'Resolution notes',{required:true,max:2000});
    if(typeof req.body.key!=='string'||!/^[a-f0-9]{64}$/.test(req.body.key))fail(400,'Refresh this priority card before resolving it.');
    return {$set:{crm_handled:{key:req.body.key,at:now,until:new Date(at(now)+4*3600000).toISOString(),by:req.user.id}},note:'Priority handled: '+note};
  })));
  router.post('/crm/leads/:id/step-in',route(async(req,res)=>{
    if(!isManager(req.user))fail(403,'Only managers can step in.');
    return mutation(req,res,'step_in',(lead,now)=>({$set:{crm_intervention:{by:req.user.id,name:req.user.name,at:now}},note:'Manager stepped in: '+string(req.body.notes,'Manager notes',{required:true,max:2000})}));
  }));
  router.post('/crm/leads/:id/stage',route(async(req,res)=>mutation(req,res,'stage',(lead,now)=>{
    if(!['new_lead','following_up','returned'].includes(req.body.status))fail(400,'Use the deal workflow for a sale and manager review for a loss.');
    if(lead.loss_review?.status==='pending'||['sold','lost'].includes(lead.status))fail(409,'Resolve the existing deal or loss review before moving this customer.');
    return {$set:{status:req.body.status},$addToSet:{booran_edited_fields:'status'},$push:{stage_history:{from:lead.status,to:req.body.status,at:now,by:req.user.id}},note:'Stage changed to '+req.body.status+': '+string(req.body.notes,'Stage notes',{required:true,max:2000})};
  })));
  router.post('/crm/leads/:id/signals',route(async(req,res)=>mutation(req,res,'signals',(lead,now)=>{
    const signals={...lead.crm_signals};
    for(const name of ['deposit_cents','required_deposit_cents','finance_approved_cents','opportunity_value_cents'])if(Object.hasOwn(req.body,name)){const value=req.body[name];if(value!==null&&(!Number.isSafeInteger(value)||value<0||value>1000000000))fail(400,'Enter valid non-negative amounts.');signals[name]=value;}
    for(const name of ['finance_started','trade_in'])if(Object.hasOwn(req.body,name)){if(typeof req.body[name]!=='boolean')fail(400,'Choose valid intent signals.');signals[name]=req.body[name];}
    return {$set:{crm_signals:signals},note:'Opportunity and payment information updated: '+string(req.body.notes,'Signal notes',{required:true,max:2000})};
  })));
  router.patch('/crm/appointments/:id',route(async(req,res)=>{
    if(req.user.role==='contractor')fail(403,'A sales account is required.');
    const db=await database(req),row=await db.collection('appointments').findOne({_id:makeId(req.params.id)});
    if(!row)fail(404,'Appointment not found.');
    if(!['Confirmed','Completed','No Show','Cancelled'].includes(req.body.status))fail(400,'Choose a valid appointment outcome.');
    if(row.status===req.body.status)return res.json({success:true,data:row});
    if(['Completed','Cancelled','No Show'].includes(row.status))fail(409,'This appointment already has an outcome.');
    if(['Completed','No Show'].includes(req.body.status) && at(row.when)>Date.now())fail(409,'A future appointment cannot be marked attended.');
    const now=new Date().toISOString(),changed=await db.collection('appointments').findOneAndUpdate({_id:row._id,status:row.status},{$set:{status:req.body.status,...(req.body.status==='Confirmed'?{confirmed:true,confirmed_at:now}:{}),...(req.body.status==='Completed'?{shown_at:now}:{}),updatedAt:now},$push:{status_history:{status:req.body.status,at:now,by:req.user.id}}},{returnDocument:'after'});
    if(!changed)fail(409,'The appointment changed. Refresh before saving.');caches.invalidate();res.json({success:true,data:changed});
  }));
  router.post('/crm/deals/:id/appointment',route(async(req,res)=>{
    if(!isManager(req.user))fail(403,'Only managers can link a sale.');
    const db=await database(req),deal=await db.collection('deals').findOne({_id:makeId(req.params.id)});
    if(!deal)fail(404,'Deal not found.');
    const appointment=await db.collection('appointments').findOne({_id:makeId(req.body.appointmentId),leadId:deal.lead_id,status:'Completed'});
    if(!appointment || appointment.dealership!==deal.dealership || at(appointment.shown_at || appointment.when)>at(deal.completed_at || deal.createdAt))fail(409,'Choose an attended appointment for this customer before the sale.');
    if(deal.appointment_id && String(deal.appointment_id)!==String(appointment._id))fail(409,'This deal already belongs to another appointment.');
    const changed=await db.collection('deals').findOneAndUpdate({_id:deal._id,appointment_id:deal.appointment_id || null},{$set:{appointment_id:String(appointment._id),appointment_linked_by:req.user.id,appointment_linked_at:new Date().toISOString()}});
    if(!changed)fail(409,'The deal changed. Refresh before linking its appointment.');
    caches.invalidate();res.json({success:true});
  }));
}
module.exports={fetchReport,installCrmReport,reportWindow,reportSettingsSite,evidence,priority,summarize,buildReport,drillRows,publicRow,caches,active,isLeadOver60Days,currentPriorityRows,readVisibleReportLeads};
