const {test}=require('node:test'),assert=require('node:assert/strict');
const {dailyTraffic,trafficLight}=require('../lib/daily-traffic');
const date='2026-11-20',now=new Date('2026-11-20T05:00:00Z'),at='2026-11-20T01:00:00Z';
const staff=[{_id:'a',name:'Alice',role:'sales_consultant'},{_id:'b',name:'Bob',role:'sales_consultant'},{_id:'c',name:'Charlie',role:'sales_consultant'}];
function input(){
 return {staff,leads:[
  {_id:'a1',customer_name:'A One',owner_id:'a',created_at:'2026-11-19T23:00:00Z',diary_entries:[{author_id:'a',date:at,note:'Customer update'}]},
  {_id:'a2',customer_name:'A Two',owner_id:'a',created_at:'2026-11-19T23:00:00Z',next_action:{author_id:'a',recorded_at:at,due_at:'2026-11-21T01:00:00Z',status:'open',title:'Call'}},
  {_id:'b1',customer_name:'B One',owner_id:'b',created_at:'2026-11-19T23:00:00Z',assigned_at:at,assigned_by:'m'},
  {_id:'oldAllocated',customer_name:'Old Allocated',owner_id:'b',created_at:'2026-11-01T01:00:00Z',assigned_at:at,assigned_by:'m'},
  {_id:'u1',customer_name:'Unassigned',created_at:'2026-11-19T23:00:00Z'},
  {_id:'old',owner_id:'a',created_at:'2026-10-01T00:00:00Z',diary_entries:[{author_id:'a',date:at,note:'Existing customer update'}]},
 ],media:[{_id:'v1',lead_id:'a1',user_id:'a',status:'ready',content_type:'video/mp4',created_at:at}],
 messages:[{_id:'m1',lead_id:'a1',user_id:'a',status:'sent',created_at:at,attachments:[{content_type:'video/mp4',id:'v1'}]}],tasks:[],deals:[],appointments:[]};
}

test('Call Connect rollover starts at 6:15 pm in Melbourne under either UTC offset', () => {
 const {callConnectRolloverAt}=require('../lib/call-connect-workday');
 const lead={dealership_name:'South Morang Hyundai',source:'Nextgate',nexgate:{channel:'Call connect'}};
 for(const [cutoff,midnight] of [
  ['2026-11-20T07:15:00Z','2026-11-20T13:00:00Z'],
  ['2026-10-03T08:15:00Z','2026-10-03T14:00:00Z'],
 ]) {
  assert.equal(callConnectRolloverAt(lead,Date.parse(cutoff)-1),null);
  assert.equal(callConnectRolloverAt(lead,Date.parse(cutoff)),Date.parse(midnight));
  assert.equal(callConnectRolloverAt(lead,Date.parse(midnight)-1),Date.parse(midnight));
  assert.equal(callConnectRolloverAt(lead,Date.parse(midnight)),null);
  assert.equal(callConnectRolloverAt({...lead,dealership_name:'South Morang Kia'},Date.parse(cutoff)),null);
  assert.equal(callConnectRolloverAt({...lead,nexgate:{channel:'Website'}},Date.parse(cutoff)),null);
 }
});

test('SMHY inbound availability honours receipt time and releases at 12:01 am Melbourne time in both seasons', () => {
 const {inboundReleaseAt,inboundHoldQuery}=require('../lib/inbound-lead-workday');
 const lead={dealership_name:'South Morang Hyundai',source:'Inbound Email',created_at:'2026-11-20T02:00:00Z'};
 for (const [evening,release] of [
  ['2026-12-04T07:05:00Z','2026-12-04T13:01:00Z'],
  ['2027-07-11T08:05:00Z','2027-07-11T14:01:00Z'],
 ]) {
  const cutoff=Date.parse(evening),available=Date.parse(release);
  assert.equal(inboundReleaseAt({...lead,sales_floor_received_at:new Date(cutoff-1)}),null);
  assert.equal(inboundReleaseAt({...lead,sales_floor_received_at:evening}),available);
  assert.equal(inboundReleaseAt({...lead,sales_floor_received_at:new Date(available-60000)}),null);
  assert.equal(inboundHoldQuery(new Date(cutoff-1)),null);
  assert.ok(inboundHoldQuery(new Date(cutoff)));
  assert.ok(inboundHoldQuery(new Date(available-1)));
  assert.equal(inboundHoldQuery(new Date(available)),null);
  assert.equal(inboundReleaseAt({...lead,source:'Walk-in Showroom',sales_floor_received_at:evening}),null);
  assert.equal(inboundReleaseAt({...lead,dealership_name:'BYD South Morang',sales_floor_received_at:evening}),null);
 }
});

test('approved Lost prospects leave active targets and have a unique daily loss count attributed to their salesperson',()=>{
 const data=input(); Object.assign(data.leads[0],{status:'lost',lost_at:at,loss_review:{status:'approved',reviewed_at:at}});
 data.tasks.push({_id:'closed-task',lead_id:'a1',assignee_id:'a',status:'open',due_at:at,createdAt:at});
 const report=dailyTraffic(data,date,now),alice=report.members.find(row=>row.id==='a');
 assert.equal(alice.newCustomers,1);assert.equal(alice.counts.lost,1);assert.equal(alice.signals.lost,'grey');
 assert.equal(report.summary.counts.lost,1);assert.equal(report._losses[0].leadId,'a1');
 assert.equal(report._tasks.length,0);assert.ok(report._diary.every(row=>row.leadId!=='a1'));
});
test('traffic lights distinguish complete, partial, missing and no-workload states',()=>{
 assert.equal(trafficLight(0,0),'grey');assert.equal(trafficLight(0,2),'red');assert.equal(trafficLight(1,2),'amber');assert.equal(trafficLight(2,2),'green');
});

test('Diary Items includes new customers without actions, with summary and salesperson counts matching the drilldown',()=>{
 const data=input();const result=dailyTraffic(data,date,now),alice=result.members.find(row=>row.id==='a');
 assert.equal(alice.counts.diaryItems,2);assert.equal(alice.coverage.diaryItems,1);assert.equal(alice.signals.diaryItems,'amber');
 assert.equal(result.summary.counts.diaryItems,4);assert.equal(result._diary.length,4);
 assert.ok(result._diary.some(row=>row.leadId==='a1'&&row.kind==='new_lead'&&!row.complete));
 data.tasks.push({_id:'new-customer-task',lead_id:'a1',assignee_id:'a',title:'Phone customer',due_at:at,createdAt:at,status:'open'});
 const withTask=dailyTraffic(data,date,now);
 assert.equal(withTask.members.find(row=>row.id==='a').counts.diaryItems,2);
 assert.equal(withTask._diary.filter(row=>row.leadId==='a1').length,1,'existing diary item represents the new customer once');
});

test('Sold includes direct sold-stage changes and deduplicates completed-deal outcomes for that customer and day',()=>{
 const data=input();Object.assign(data.leads[0],{status:'sold',stage_history:[{to:'sold',at}],sold_at:at});
 let report=dailyTraffic(data,date,now);assert.equal(report.members[0].counts.sales,1);assert.equal(report.summary.counts.sales,1);assert.equal(report._sales.length,1);
 data.deals.push({_id:'deal',lead_id:'a1',owner_id:'a',status:'completed',completed_at:at});
 report=dailyTraffic(data,date,now);assert.equal(report.summary.counts.sales,1);assert.equal(report._sales.length,1);
 data.leads[1].status='sold';data.leads[1].sold_at='2026-11-19T01:00:00Z';
 report=dailyTraffic(data,date,now);assert.equal(report.summary.counts.sales,1,'older sold outcome is not counted today');
 assert.equal(report.members[0].signals.sales,'grey');
});
test('daily-new targets exclude existing-customer activity and partial actions do not imply complete customer coverage',()=>{
 const result=dailyTraffic(input(),date,now),alice=result.members.find(row=>row.id==='a'),bob=result.members.find(row=>row.id==='b'),charlie=result.members.find(row=>row.id==='c');
 assert.equal(alice.newCustomers,2);assert.equal(alice.counts.customersUpdated,2);
 assert.equal(alice.coverage.videosSent,1);assert.equal(alice.signals.videosSent,'amber');
 assert.equal(alice.coverage.nextActionsSet,1);assert.equal(alice.signals.nextActionsSet,'amber');
 assert.equal(alice.fullyCovered,0);assert.equal(alice.coverageSignal,'red');
 assert.equal(bob.newCustomers,1);assert.equal(bob.signals.videosSent,'red');
 assert.equal(charlie.newCustomers,0);assert.equal(charlie.signals.videosSent,'grey');assert.equal(charlie.signals.sales,'grey');
 assert.equal(result.summary.newCustomers,4);assert.equal(result.dailyUnassigned,1);
});
test('coverage is unique per customer, includes unassigned daily work and reaches green only when both actions are complete',()=>{
 const data=input();
 data.messages.push({...data.messages[0],_id:'duplicate'});
 let result=dailyTraffic(data,date,now);assert.equal(result.members[0].coverage.videosSent,1);
 data.leads[0].next_action={author_id:'a',recorded_at:at,due_at:'2026-11-21T00:00:00Z',status:'open'};
 data.media.push({...data.media[0],_id:'v2',lead_id:'a2'});
 data.messages.push({...data.messages[0],_id:'m2',lead_id:'a2',attachments:[{id:'v2',content_type:'video/mp4'}]});
 result=dailyTraffic(data,date,now);
 assert.equal(result.members[0].coverageSignal,'green');assert.equal(result.members[0].coveragePercent,100);
 assert.equal(result.summary.fullyCovered,2);assert.equal(result.summary.coveragePercent,50);assert.equal(result.summary.coverageSignal,'amber');
});
test('future, failed or inbound messages and unapproved schedules do not satisfy required coverage',()=>{
 const data=input();data.messages[0].status='failed';
 data.messages.push({...data.messages[0],status:'sent',direction:'inbound'}, {...data.messages[0],status:'queued',created_at:'2026-11-20T10:00:00Z'});
 data.leads[1].next_action.status='awaiting_approval';
 const result=dailyTraffic(data,date,now);assert.equal(result.members[0].coverage.videosSent,0);assert.equal(result.members[0].coverage.nextActionsSet,0);
});
test('same-day reassignment moves coverage to the final owner without changing the historical workday',()=>{
 const data=input();data.leads=[
  {_id:'a1',customer_name:'Assigned',owner_id:'b',created_at:'2026-11-19T23:00:00Z',diary_entries:[
   {kind:'assignment',assignee_id:'a',date:'2026-11-19T23:30:00Z'},
   {kind:'assignment',assignee_id:'b',date:at},
  ]},
  {_id:'hist',customer_name:'Historical',owner_id:'b',created_at:'2026-11-19T00:30:00Z',diary_entries:[
   {kind:'assignment',assignee_id:'a',date:'2026-11-19T01:00:00Z'},
   {kind:'assignment',assignee_id:'b',date:at},
  ]},
 ];
 let result=dailyTraffic(data,date,now);assert.equal(result.members[0].newCustomers,0);assert.equal(result.members[1].newCustomers,1);assert.equal(result.members[1].coverage.videosSent,1);
 result=dailyTraffic({...data,messages:[],media:[]},'2026-11-19',now);assert.equal(result.members[0].newCustomers,1);assert.equal(result.members[1].newCustomers,0);
});
test('future appointments created on the workday schedule the follow-up and overdue tasks keep an independent target',()=>{
 const data=input();data.appointments=[{leadId:'a1',createdAt:at,when:'2026-11-21T00:00:00Z',status:'Confirmed'}];
 data.tasks=[{_id:'task',assignee_id:'a',lead_id:'old',status:'open',due_at:'2026-11-19T00:00:00Z'}];
 const result=dailyTraffic(data,date,now);
 assert.equal(result.members[0].fullyCovered,1);assert.equal(result.members[0].targets.tasksCompleted,1);assert.equal(result.members[0].signals.tasksCompleted,'red');
});


test('appointment aliases cover the canonical customer and tasks due later today are daily work',()=>{
 const data=input();data.leads[0].deal_id='socket-alias';
 data.appointments=[{leadId:'socket-alias',createdAt:at,when:'2026-11-21T01:00:00Z',status:'Booked'}];
 data.tasks=[{_id:'later',assignee_id:'a',lead_id:'old',createdAt:at,due_at:'2026-11-20T09:00:00Z',status:'open'},
 {_id:'future',assignee_id:'a',lead_id:'old',createdAt:'2026-11-20T10:00:00Z',due_at:'2026-11-20T11:00:00Z',status:'open'}];
 const report=dailyTraffic(data,date,now);assert.equal(report.members[0].fullyCovered,1);assert.equal(report.members[0].targets.tasksCompleted,1);assert.equal(report.members[0].counts.nextActionsSet,2);
});

test('a salesperson historical view cannot create another salesperson row from assignment history',()=>{
 const data=input();data.viewerId='a';data.staff=[staff[0]];data.leads=[{_id:'a1',owner_id:'a',owner_name:'Alice',assigned_at:at,created_at:'2020-01-01T00:00:00Z',diary_entries:[
 {kind:'assignment',assignee_id:'b',date:'2026-11-19T01:00:00Z'},{kind:'assignment',assignee_id:'a',date:at}]}];
 const report=dailyTraffic(data,'2026-11-19',now);assert.equal(report.summary.newCustomers,0);assert.equal(report.members.length,1);assert.equal(report.members[0].id,'a');
});

test('daily sales drilldowns retain all sales even beyond the 50-event activity preview',()=>{
 const data=input();data.deals=Array.from({length:55},(_,i)=>({_id:'sale-'+i,lead_id:'a1',owner_id:'a',status:'completed',completed_at:new Date(Date.parse(at)+i*1000).toISOString()}));
 const report=dailyTraffic(data,date,now);assert.equal(report.summary.counts.sales,55);assert.equal(report._sales.length,55);assert.equal(report.members[0].events.length,50);
});


test('pending date overrides do not earn schedule credit or add due task workload',()=>{
 const data=input();data.leads[1].next_action.status='awaiting_approval';data.tasks=[{_id:'pending',kind:'next_action',assignee_id:'a',lead_id:'a2',createdAt:at,due_at:at,status:'awaiting_approval'}];
 const report=dailyTraffic(data,date,now);assert.equal(report.members[0].counts.nextActionsSet,0);assert.equal(report.members[0].coverage.nextActionsSet,0);assert.equal(report.members[0].targets.tasksCompleted,0);
});


test('completed appointments retain schedule credit and later cancellations do not rewrite earlier workdays',()=>{
 const data=input();data.appointments=[{leadId:'a1',createdAt:at,when:'2026-11-20T03:00:00Z',status:'Completed'}];
 assert.equal(dailyTraffic(data,date,now).members[0].fullyCovered,1);
 data.appointments[0].status='Cancelled';data.appointments[0].status_history=[{status:'Cancelled',at:'2026-11-21T01:00:00Z'}];
 assert.equal(dailyTraffic(data,date,new Date('2026-11-22T01:00:00Z')).members[0].fullyCovered,1);
 data.appointments[0].status_history[0].at='2026-11-20T04:00:00Z';assert.equal(dailyTraffic(data,date,now).members[0].fullyCovered,0);
});
