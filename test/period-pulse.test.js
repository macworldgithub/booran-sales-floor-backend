const {test}=require('node:test'),assert=require('node:assert/strict');
const {pulsePeriod,periodPulse}=require('../lib/period-pulse');
const {renderPeriodPulseHtml}=require('../lib/period-pulse-pdf');
const now=new Date('2027-01-15T00:00:00Z');

test('Pulse uses complete Melbourne weeks and months, including DST, leap days and year boundaries',()=>{
 const week=pulsePeriod('week','2026-11-25',now);
 assert.deepEqual([week.startDate,week.endDate,week.from,week.to],['2026-11-23','2026-11-29','2026-11-22T13:00:00.000Z','2026-11-29T13:00:00.000Z']);
 assert.equal(pulsePeriod('week','2026-11-29',now).startDate,week.startDate);
 assert.equal(pulsePeriod('week','2026-11-30',now).startDate,'2026-11-30');
 const dst=pulsePeriod('week','2026-10-04',now);assert.equal((Date.parse(dst.to)-Date.parse(dst.from))/3600000,167);
 const autumn=pulsePeriod('week','2026-04-05',now);assert.equal((Date.parse(autumn.to)-Date.parse(autumn.from))/3600000,169);
 const leap=pulsePeriod('month','2024-02-10',now);assert.equal(leap.endDate,'2024-02-29');
 const december=pulsePeriod('month','2026-12-10',now);assert.equal(december.to,'2026-12-31T13:00:00.000Z');
 assert.throws(()=>pulsePeriod('year','2026-11-25',now),/weekly or monthly/);
 assert.throws(()=>pulsePeriod('week','2026-02-31',now));assert.throws(()=>pulsePeriod('month','2099-01-01',now),/earlier/);
});

function fixture(){
 const range=pulsePeriod('week','2026-11-25',now),at='2026-11-24T01:00:00Z';
 return {range,staff:[{_id:'rep',name:'Rep <script>',role:'sales_consultant'}],leads:[
  {_id:'lead',owner_id:'rep',created_at:range.from,status:'sold'},
  {_id:'missed',owner_id:'rep',created_at:'2026-11-29T12:59:59.999Z'},
  {_id:'unassigned',created_at:at},
  {_id:'old',owner_id:'rep',created_at:'2020-01-01T00:00:00Z'},
  {_id:'next',owner_id:'rep',created_at:range.to},
  {_id:'merged',owner_id:'rep',created_at:at,merged_into:'lead'}],
 media:[{_id:'video',lead_id:'lead',user_id:'rep',created_at:at,status:'ready',content_type:'video/mp4'}],
 messages:[1,2].map(id=>({_id:'send'+id,lead_id:'lead',user_id:'rep',created_at:'2026-11-28T01:00:00Z',status:'sent',attachments:[{id:'video',content_type:'video/mp4'}]})),
 mediaEvents:[{media_id:'video',event:'view',created_at:'2026-11-29T12:59:59Z'},{media_id:'video',event:'review',created_at:at}]};
}
test('period coverage crosses workdays, deduplicates sends/views and keeps missed and unassigned leads in totals',()=>{
 const input=fixture(),report=periodPulse(input,input.range,now);
 assert.deepEqual(report.summary,{newLeads:3,recorded:1,sent:1,played:1,leadsWithVideo:1,withoutVideo:2,coverage:33,playRate:100});
 assert.equal(report.members.find(row=>row.id==='unassigned').withoutVideo,1);assert.equal(report.partial,false);
 const partial=periodPulse(input,input.range,new Date('2026-11-25T01:00:00Z'));
 assert.equal(partial.summary.newLeads,2);assert.equal(partial.summary.sent,0);assert.equal(partial.partial,true);
});
test('activity outside the period, failed/inbound/system messages and merged customers do not earn coverage',()=>{
 const input=fixture();input.messages[0].created_at=input.range.to;input.messages[1].status='failed';
 input.messages.push({...input.messages[0],_id:'incoming',created_at:input.range.from,direction:'inbound',status:'sent'},
  {...input.messages[0],_id:'automation',created_at:input.range.from,user_id:'system',status:'sent'});
 const report=periodPulse(input,input.range,now);assert.equal(report.summary.leadsWithVideo,0);assert.equal(report.summary.played,0);assert.equal(report.summary.withoutVideo,3);
});
test('same-customer pasted links cover new leads while old source dates and later views cannot inflate period KPIs',()=>{
 const {shareUrl}=require('../lib/customer-messages'),input=fixture(),token='a'.repeat(64);
 input.media[0].share_token=token;input.media[0].created_at='2026-10-01T00:00:00Z';
 input.messages=[{_id:'link',lead_id:'lead',status:'sent',created_at:'2026-11-28T01:00:00Z',body:'Watch ('+shareUrl({share_token:token})+').'}];
 input.mediaEvents=[{media_id:'video',event:'view',created_at:input.range.to}];
 input.leads[1].source_created_at='2020-01-01T00:00:00Z';input.leads[1].assigned_at=input.range.from;
 let report=periodPulse(input,input.range,now);assert.equal(report.summary.newLeads,2);assert.equal(report.summary.leadsWithVideo,1);assert.equal(report.summary.sent,1);assert.equal(report.summary.recorded,0);assert.equal(report.summary.played,0);
 input.messages[0].lead_id='unassigned';report=periodPulse(input,input.range,now);assert.equal(report.summary.sent,0,'another customer cannot earn coverage from a copied video link');
});
test('after-hours Hyundai leads land in the new month or week when their release crosses a boundary',()=>{
 const lead={_id:'overnight',dealership_name:'South Morang Hyundai',source:'Nextgate',created_at:'2026-12-31T07:10:00Z'};
 const input={leads:[lead],staff:[],messages:[],media:[]};
 const december=pulsePeriod('month','2026-12-31',now),january=pulsePeriod('month','2027-01-01',now);
 assert.equal(periodPulse(input,december,now).summary.newLeads,0);
 assert.equal(periodPulse(input,january,new Date('2026-12-31T13:00:59Z')).summary.newLeads,0);
 assert.equal(periodPulse(input,january,new Date('2026-12-31T13:01:00Z')).summary.newLeads,1);
 lead.created_at='2026-12-06T07:10:00Z';
 const week=pulsePeriod('week','2026-12-07',now);
 assert.equal(periodPulse(input,week,now).summary.newLeads,1);
});

test('monthly template escapes names, labels full dates and paginates large teams without losing totals',()=>{
 const input=fixture(),report=periodPulse(input,input.range,now);report.rooftop='BYD South Morang';
 report.members=Array.from({length:35},(_,index)=>({...report.members[0],name:index===34?'LAST REP':report.members[0].name}));
 const html=renderPeriodPulseHtml({...report,period:'month'},{userName:'Manager <img>',userRole:'sales_manager'});
 assert.match(html,/Monthly New Enquiry KPI Tracking/);assert.match(html,/23 Nov 2026 - 29 Nov 2026/);
 assert.match(html,/Rep &lt;script&gt;/);assert.doesNotMatch(html,/<script>|<img>/);assert.match(html,/Manager &lt;img&gt;/);
 assert.match(html,/Page 3 of 3/);assert.match(html,/LAST REP/);assert.equal((html.match(/<tfoot>/g)||[]).length,1);
});
