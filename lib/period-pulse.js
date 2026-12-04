const {calendarDay}=require('./pulse');
const {dayKey}=require('./followup-policy');
const {fail}=require('./workflow-route');
const {allocationOnly,isManager}=require('./roles');
const {shareUrl}=require('./customer-messages');
const {ownerAt,leadWorkday}=require('./daily-traffic');
const {firstDay,inboundCarryoverQuery}=require('./inbound-lead-workday');
const {callConnectCarryoverQuery}=require('./call-connect-workday');

const shift=(date,days)=>new Date(Date.parse(date+'T00:00:00Z')+days*86400000).toISOString().slice(0,10);
function pulsePeriod(period,date=dayKey(),now=new Date()) {
 if(!['week','month'].includes(period))fail(400,'Choose a weekly or monthly Pulse report.');
 calendarDay(date);
 if(date>dayKey(now))fail(400,'Choose today or an earlier Melbourne workday.');
 let startDate,endDate;
 if(period==='week'){
  startDate=shift(date,-(new Date(date+'T00:00:00Z').getUTCDay()+6)%7);
  endDate=shift(startDate,6);
 }else{
  startDate=date.slice(0,7)+'-01';
  endDate=new Date(Date.UTC(+date.slice(0,4),+date.slice(5,7),0)).toISOString().slice(0,10);
 }
 return {period,startDate,endDate,from:calendarDay(startDate).$gte,to:calendarDay(endDate).$lt,timezone:'Australia/Melbourne'};
}

function periodLeadSelection(range) {
 const iso={$gte:range.from,$lt:range.to},dates={$gte:new Date(range.from),$lt:new Date(range.to)};
 return {
  query:{$or:[...['created_at','source_created_at','createdAt','sales_floor_received_at'].flatMap(field=>[{[field]:iso},{[field]:dates}]),
   range.startDate>firstDay?inboundCarryoverQuery(range.from):callConnectCarryoverQuery(range.from)]},
  projection:{_id:1,owner_id:1,owner_name:1,assigned_at:1,created_at:1,source_created_at:1,createdAt:1,
   dealership_name:1,source:1,sales_floor_received_at:1,'nexgate.channel':1,
   diary_entries:{$filter:{input:{$ifNull:['$diary_entries',[]]},as:'note',cond:{$or:[
    {$eq:['$$note.kind','assignment']},
    {$regexMatch:{input:{$ifNull:['$$note.note','']},regex:'^Assigned to '}},
    {$eq:['$$note.note','Returned to the unassigned queue.']},
   ]}}},
  },
 };
}

// Counts use distinct videos; sending the same video twice cannot inflate coverage.
function periodPulse(input,range,now=new Date()) {
 const end=Math.min(Date.parse(range.to)-1,+now),inRange=value=>Date.parse(value)>=Date.parse(range.from)&&Date.parse(value)<=end;
 const leads=input.leads.filter(row=>!row.merged_into),byLead=new Map(leads.map(row=>[String(row._id),row]));
 const staff=input.staff.filter(row=>!allocationOnly(row)),accounts=new Map(staff.map(row=>[String(row._id||row.id),row]));
 const rows=new Map(),rowFor=id=>{
  const key=id||'unassigned';
  if(!rows.has(key))rows.set(key,{id:key,name:id?(accounts.get(id)?.name||leads.find(lead=>String(lead.owner_id)===id)?.owner_name||'Salesperson unavailable'):'Unassigned',newLeads:0,leadsWithVideo:0,recorded:new Set(),sent:new Set(),played:new Set()});
  return rows.get(key);
 };
 const owner=lead=>String(ownerAt(lead,end,staff)||'')||null;
 const actor=(id,lead,at)=>{
  const fallback=String(ownerAt(lead,Date.parse(at),staff)||'')||null,person=accounts.get(String(id));
  return person&&!(isManager(person)&&fallback&&fallback!==String(id))?String(id):fallback;
 };
 const media=input.media.filter(file=>byLead.has(String(file.lead_id))&&file.status==='ready'&&file.visibility!=='private'&&file.content_type?.startsWith('video/'));
 const byId=new Map(media.map(file=>[String(file._id),file])),byToken=new Map(media.map(file=>[file.share_token,file]));
 const sentLeads=new Set(),allRecorded=new Set(),allSent=new Set(),allPlayed=new Set();
 for(const file of media)if(inRange(file.created_at)){
  const id=String(file._id);allRecorded.add(id);rowFor(actor(file.user_id,byLead.get(String(file.lead_id)),file.created_at)).recorded.add(id);
 }
 const viewed=new Set((input.mediaEvents||[]).filter(event=>event.event==='view'&&inRange(event.created_at)).map(event=>String(event.media_id)));
 const prefix=shareUrl({share_token:''});
 for(const message of [...input.messages].sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at))){
  const lead=byLead.get(String(message.lead_id));
  if(!lead||!inRange(message.created_at)||message.direction==='inbound'||['system','trade-in-automation'].includes(message.user_id)||!['queued','accepted','sent','delivered','success'].includes(message.status))continue;
  const videos=new Set();
  for(const [index,file] of (message.attachments||[]).entries())if(file.content_type?.startsWith('video/')){
   const linked=byId.get(String(file.id));
   if(linked&&String(linked.lead_id)!==String(lead._id))continue;
   videos.add(file.id?String(file.id):String(message._id)+':'+index);
  }
  for(const url of String(message.body||'').match(/https?:\/\/[^\s<>"']+/g)||[]){
   const token=url.startsWith(prefix)&&/^([a-f0-9]{64})(?=$|[.,!?;:)\]?#])/.exec(url.slice(prefix.length))?.[1],file=token&&byToken.get(token);
   if(file&&String(file.lead_id)===String(lead._id))videos.add(String(file._id));
  }
  if(!videos.size)continue;
  sentLeads.add(String(lead._id));
  for(const id of videos){
   // Attribute each distinct video once, to its first send in this period.
   if(allSent.has(id))continue;
   allSent.add(id);const row=rowFor(actor(message.user_id,lead,message.created_at));row.sent.add(id);
   if(viewed.has(id)){allPlayed.add(id);row.played.add(id);}
  }
 }
 for(const lead of leads){
  const {created,rollover}=leadWorkday(lead);
  const effective=rollover??created;
  if(!Number.isFinite(effective)||effective<Date.parse(range.from)||effective>end)continue;
  const row=rowFor(owner(lead));row.newLeads++;if(sentLeads.has(String(lead._id)))row.leadsWithVideo++;
 }
 const metrics=row=>({newLeads:row.newLeads,recorded:row.recorded.size,sent:row.sent.size,played:row.played.size,leadsWithVideo:row.leadsWithVideo,withoutVideo:row.newLeads-row.leadsWithVideo,
  coverage:row.newLeads?Math.round(row.leadsWithVideo/row.newLeads*100):null,playRate:row.sent.size?Math.round(row.played.size/row.sent.size*100):null});
 const members=[...rows.values()].map(row=>({id:row.id,name:row.name,...metrics(row)})).sort((a,b)=>b.newLeads-a.newLeads||a.name.localeCompare(b.name));
 const summary=metrics({newLeads:members.reduce((n,row)=>n+row.newLeads,0),leadsWithVideo:members.reduce((n,row)=>n+row.leadsWithVideo,0),recorded:allRecorded,sent:allSent,played:allPlayed});
 return {...range,computedAt:now.toISOString(),partial:end<Date.parse(range.to)-1,members,summary};
}
module.exports={pulsePeriod,periodLeadSelection,periodPulse};
