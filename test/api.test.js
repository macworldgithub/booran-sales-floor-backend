const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { ObjectId } = require('mongodb');
const { createApp } = require('../server');
const { hashPassword } = require('../lib/password');
const { syncSmsCampaign } = require('../lib/sms-campaign-sync');

test('trade price alerts show current offers to the authorised site managers until approval', async t => {
  const { request, records, user } = await api(t);
  const lead = records.leads[0], site = lead.dealership_name, now = '2026-12-03T01:00:00.000Z';
  const offer = (id, round) => ({ id, round, name: 'Fixture valuer', amount_cents: 1425000, notes: 'Private price note', createdAt: now });
  const appraisal = (rego, overrides) => ({ _id: new ObjectId(), lead_id: String(lead._id), dealership: site, rego,
    year: 2022, make: 'Hyundai', model: 'Tucson', submitted_for_valuation_at: now, valuation_state: 'awaiting_offers',
    workflow_status: 'awaiting_offers', valuation_round: 2, ...overrides });
  const current = appraisal('REVIEW1', { offers: [offer('old', 1), offer('new', 2)], revision: 0 });
  const manual = appraisal('MANUAL1', { offers: [offer('manual')], submitted_for_valuation_at: undefined, valuation_state: undefined, workflow_status: 'ready' });
  records.appraisals = [current, manual, appraisal('OLDROUND', { offers: [offer('only-previous', 1)] }),
    appraisal('APPROVED', { valuation_state: 'approved', offers: [offer('approved', 2)] }),
    appraisal('CLOSED', { workflow_status: 'lost', offers: [offer('closed', 2)] }),
    appraisal('FOREIGN', { dealership: 'Booran Cheltenham', offers: [offer('foreign', 2)] })];
  const url = '/appraisals/prices-received';
  let response = await request(url);
  assert.equal(response.status, 200, response.body.error);
  assert.equal(response.body.data.total, 2);
  assert.deepEqual(response.body.data.items.map(item => [item.rego, item.offerCount]).sort(), [['MANUAL1', 1], ['REVIEW1', 1]]);
  assert.doesNotMatch(JSON.stringify(response.body), /Private price note|1425000|FOREIGN/);
  const approved = await request(`/appraisals/${current._id}/valuation`, { method: 'POST', body: JSON.stringify({ revision: 0, amountCents: 1300000, bufferCents: 0 }) });
  assert.equal(approved.status, 200, approved.body.error);
  response = await request(url);
  assert.deepEqual(response.body.data.items.map(item => item.rego), ['MANUAL1']);
  user.role = 'sales_consultant';
  assert.equal((await request(url)).status, 403);
});

test('inspection upload streams a large JPEG in confirmed chunks while licence photos retain their size limit', async t => {
  const chunks = [];
  const { request, records, baseUrl, token } = await api(t, { storage: { ...require('../lib/media-storage'),
    prepare: async () => ({ chunk_size: 2 * 1024 * 1024 }),
    uploadChunk: async (row, offset, bytes) => { chunks.push({ offset, size: bytes.length }); return offset + bytes.length; },
    complete: async () => {},
  } });
  const base = `/leads/${records.leads[0]._id}/media`;
  const photo = Buffer.alloc(3 * 1024 * 1024);
  photo.set([0xff, 0xd8, 0xff, 0xe1]);
  const metadata = { name: 'phone-gallery.jpg', content_type: 'image/jpeg', visibility: 'private', size: photo.length };
  const start = purpose => request(base, { method: 'POST', body: JSON.stringify({ ...metadata, purpose }) });
  assert.equal((await start('licence')).status, 400);
  const prepared = await start('inspection');
  assert.equal(prepared.status, 201, prepared.body.error);
  const path = `${base}/${prepared.body.data.id}`;
  for (let offset = 0; offset < photo.length; offset += prepared.body.data.upload.chunk_size) {
    const bytes = photo.subarray(offset, offset + prepared.body.data.upload.chunk_size);
    const response = await fetch(`${baseUrl}${path}/content?offset=${offset}`, { method: 'PUT', headers: {
      cookie: `booran_session=${token}`, 'content-type': 'application/octet-stream',
    }, body: bytes });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.next_offset, offset + bytes.length);
  }
  assert.deepEqual(chunks, [{ offset: 0, size: 2 * 1024 * 1024 }, { offset: 2 * 1024 * 1024, size: 1024 * 1024 }]);
  const completed = await request(`${path}/complete`, { method: 'POST', body: '{}' });
  assert.equal(completed.status, 200, completed.body.error);
  assert.equal(records.message_media[0].status, 'ready');
  assert.equal(records.message_media[0].content_type, 'image/jpeg');
});

test('stale merge reviews for already-merged incoming customers clear safely and retry without duplicating history', async t => {
  const {request,records,user}=await api(t),primary=records.leads[0],site=primary.dealership_name;
  primary.customer_phone='+61481711893';primary.customer_email='';primary.owner_id=String(user._id);primary.status='following_up';
  const secondary={_id:new ObjectId(),dealership_name:site,customer_name:'SMS Connect Prospect',customer_phone:primary.customer_phone,merged_into:String(primary._id)};
  records.leads.push(secondary);
  primary.source_refs=[{provider_id:String(secondary._id),source:'DealerSocket',external:{model:'Current source details'}}];
  const incoming={...secondary,merged_into:undefined,customer_email:'missing@example.test',notes:'Imported enquiry details',source:'DealerSocket',external:{model:'Outdated snapshot'},loss_review:{status:'pending'},next_action:{title:'Old resolved follow-up'}};
  const stamp=new Date(Date.now()-1000);records.lead_merge_requests=[{_id:'stale-fixture',dealership:site,phone:primary.customer_phone,status:'open',updatedAt:stamp,incoming,candidate_ids:[String(primary._id)]}];
  records.lead_email_receipts=[{_id:'receipt',merge_request_id:'stale-fixture',status:'merge_review'}];
  let response=await request('/merge-requests');assert.equal(response.status,200,response.body.error);assert.equal(response.body.data[0].incomingPrimaryId,String(primary._id));
  const payload={primaryId:String(primary._id),confirmed:true,expectedUpdatedAt:stamp.toISOString()},resolve=()=>request('/merge-requests/stale-fixture/resolve',{method:'POST',body:JSON.stringify(payload)});
  response=await resolve();assert.equal(response.status,200,response.body.error);assert.equal(primary.customer_email,'missing@example.test');assert.equal(records.lead_merge_requests[0].status,'merged');
  assert.equal(records.lead_email_receipts[0].lead_id,String(primary._id));assert.equal(secondary.merged_into,String(primary._id));assert.equal(primary.owner_id,String(user._id));assert.equal(primary.status,'following_up');
  assert.equal(primary.source_refs.find(row=>row.provider_id===String(secondary._id)).external.model,'Current source details');assert.equal(primary.loss_review,undefined);assert.equal(primary.next_action,undefined);
  const notes=primary.diary_entries.length,revision=primary.process_revision;response=await resolve();assert.equal(response.status,200,response.body.error);assert.equal(primary.diary_entries.length,notes);assert.equal(primary.process_revision,revision);
  assert.equal((await request('/merge-requests')).body.pagination.total,0);
});

test('merge reviews resolve retired candidate aliases and reject redirecting an incoming enquiry to a different live customer',async t=>{
  const {request,records}=await api(t),primary=records.leads[0],site=primary.dealership_name;primary.customer_phone='+61469362913';
  const survivor={_id:new ObjectId(),dealership_name:site,customer_name:'Current primary',customer_phone:primary.customer_phone,status:'following_up'};
  const retiredCandidate={_id:new ObjectId(),dealership_name:site,merged_into:String(primary._id)};
  const incoming={_id:new ObjectId(),dealership_name:site,customer_name:'Incoming enquiry',customer_phone:primary.customer_phone,merged_into:String(survivor._id)};
  records.leads.push(survivor,retiredCandidate,incoming);const at=new Date();
  records.lead_merge_requests=[{_id:'alias-fixture',dealership:site,phone:primary.customer_phone,status:'open',updatedAt:at,incoming:{...incoming,merged_into:undefined},candidate_ids:[String(retiredCandidate._id)]}];
  const listed=await request('/merge-requests');assert.equal(listed.status,200,listed.body.error);const review=listed.body.data[0];
  assert.deepEqual(new Set(review.candidates.map(row=>row._id)),new Set([String(primary._id),String(survivor._id)]));assert.equal(review.incomingPrimaryId,String(survivor._id));
  const resolve=id=>request('/merge-requests/alias-fixture/resolve',{method:'POST',body:JSON.stringify({primaryId:id,confirmed:true,expectedUpdatedAt:at.toISOString()})});
  let result=await resolve(String(primary._id));assert.equal(result.status,409);assert.equal(records.lead_merge_requests[0].status,'open');assert.equal(incoming.merged_into,String(survivor._id));
  result=await resolve(String(survivor._id));assert.equal(result.status,200,result.body.error);assert.equal(records.lead_merge_requests[0].primary_id,String(survivor._id));assert.equal(primary.merged_into,undefined);
});

test('source-linked merge reviews clear without creating records and cross-site merge chains never expose or change foreign customers',async t=>{
  const {request,records}=await api(t),primary=records.leads[0],foreign=records.leads[2],site=primary.dealership_name;primary.customer_phone='+61469362913';
  const incoming={_id:new ObjectId(),dealership_name:site,customer_name:'Source enquiry',customer_phone:primary.customer_phone,source:'DealerSocket',notes:'Source alias'};
  const at=new Date();records.lead_source_links=[{_id:String(incoming._id),lead_id:String(primary._id),dealership:site}];
  records.lead_merge_requests=[{_id:'linked-fixture',dealership:site,phone:primary.customer_phone,status:'open',updatedAt:at,incoming,candidate_ids:[String(primary._id)]}];
  const count=records.leads.length;let result=await request('/merge-requests/linked-fixture/resolve',{method:'POST',body:JSON.stringify({primaryId:String(primary._id),confirmed:true,expectedUpdatedAt:at.toISOString()})});
  assert.equal(result.status,200,result.body.error);assert.equal(records.leads.length,count);assert.equal(records.lead_source_links[0].lead_id,String(primary._id));
  records.leads.push({...incoming,merged_into:String(foreign._id)});records.lead_merge_requests[0].status='open';
  result=await request('/merge-requests');assert.equal(result.status,200);assert.equal(result.body.data[0].incomingPrimaryId,null);assert.ok(!JSON.stringify(result.body).includes(foreign.customer_name));
  result=await request('/merge-requests/linked-fixture/resolve',{method:'POST',body:JSON.stringify({primaryId:String(primary._id),confirmed:true,expectedUpdatedAt:at.toISOString()})});assert.equal(result.status,409);assert.equal(records.lead_merge_requests[0].status,'open');
});

test('a confirmed incoming enquiry can survive and receive missing details, history and linked work', async t => {
  const { request, records, user } = await api(t);
  const candidate = records.leads[0], site = candidate.dealership_name, candidateId = String(candidate._id);
  const originalNote = { author: 'Original author', author_role: 'sales_consultant', date: new Date('2026-11-02T00:00:00Z'), note: 'Original diary note' };
  Object.assign(candidate, { customer_phone: '+61412345678', customer_email: 'existing@example.test', owner_id: String(user._id), owner_name: user.name,
    vehicle_make: 'Hyundai', vehicle_model: 'Tucson', nexgate: { stock_number: 'SM123' }, status: 'lost', diary_entries: [originalNote] });
  const incomingNote = { author: 'Connex integration', date: '2026-11-03T00:00:00Z', note: 'Incoming diary note' };
  const incoming = { _id: new ObjectId(), customer_name: 'Incoming Buyer', customer_phone: candidate.customer_phone, customer_email: '', owner_id: null,
    owner_name: 'Unassigned', dealership_name: site, source: 'Connex', status: 'following_up', vehicle_model: 'Tucson Elite', diary_entries: [incomingNote] };
  const id = String(incoming._id), updatedAt = new Date();
  records.lead_merge_requests = [{ _id: 'incoming-fixture', status: 'open', dealership: site, phone: incoming.customer_phone, incoming, updatedAt, candidate_ids: [candidateId] }];
  records.integration_sync = [{ _id: 'source', kind: 'connex_record', dealership: site, merge_request_id: 'incoming-fixture', outcome: 'merge_review' }];
  records.appointments = [{ _id: new ObjectId(), leadId: candidateId, dealership: site }];
  const load = async () => (await request('/merge-requests')).body.data[0];
  let review = await load();
  assert.equal(review.incomingSurvivorId, id);
  assert.equal(review.incomingIsSaved, false);
  assert.equal(review.candidates[0].stock_number, 'SM123');
  const endpoint = '/merge-requests/incoming-fixture';
  const resolve = overrides => request(`${endpoint}/resolve`, { method: 'POST', body: JSON.stringify({ primaryId: id, candidateId,
    keepIncoming: true, confirmed: true, reviewVersion: review.reviewVersion, expectedUpdatedAt: review.updatedAt, ...overrides }) });
  assert.equal((await resolve({ confirmed: false })).status, 400);
  assert.equal((await resolve({ candidateId: String(records.leads[2]._id) })).status, 409);
  assert.equal((await request(`${endpoint}/status?primaryId=${id}`)).body.data, null);
  assert.ok(!records.leads.some(row => String(row._id) === id));
  candidate.customer_email = 'updated@example.test';
  assert.equal((await resolve()).status, 409, 'editing a compared record invalidates confirmation even if the request timestamp is unchanged');
  review = await load();
  const merged = await resolve();
  assert.equal(merged.status, 200, merged.body.error);
  assert.equal(merged.body.data._id, id);
  assert.equal(merged.body.data.email, candidate.customer_email);
  assert.equal(merged.body.data.owner_id, String(user._id));
  assert.equal(merged.body.data.model, 'Tucson Elite');
  assert.equal(merged.body.data.status, 'following_up');
  assert.equal(merged.body.data.stock_number, 'SM123');
  assert.equal(candidate.merged_into, id);
  const saved = records.leads.find(row => String(row._id) === id);
  assert.deepEqual(saved.diary_entries.slice(0, 2), [incomingNote, originalNote]);
  assert.equal(records.appointments[0].leadId, id);
  assert.equal(records.integration_sync[0].lead_id, id);
  const audit = records.lead_merge_requests[0].transfer_summary;
  assert.equal(audit.selected, 'incoming');
  assert.equal(audit.secondary_id, candidateId);
  assert.ok(audit.transferred_fields.includes('customer_email') && audit.transferred_fields.includes('stock_number'));
  assert.equal(audit.appended_notes, 1);
  assert.equal((await request(`${endpoint}/status?primaryId=${id}`)).body.data._id, id);
  assert.equal((await request(`${endpoint}/status?primaryId=${candidateId}`)).status, 409);
  assert.equal((await resolve()).status, 200);
  assert.equal(saved.diary_entries.length, 3, 'retry does not duplicate the transfer or audit');
  assert.equal((await request(`/leads/${candidateId}`)).body.data._id, id);
});

test('an incoming prospect with the same phone-derived ID can be kept without overwriting the existing record', async t => {
  const { request, records } = await api(t);
  const site = records.leads[0].dealership_name;
  const post = (path, body) => request(path, { method: 'POST', body: JSON.stringify(body) });
  const prospect = { dealership: site, phone: '0412345678', name: 'Original buyer', email: 'original@example.test' };
  const created = await post('/prospects', prospect);
  assert.equal(created.status, 201, created.body.error);
  assert.match(created.body.data.sales_floor_received_at, /Z$/);
  assert.equal((await post('/prospects', { ...prospect, name: 'Preferred buyer name', email: 'incoming@example.test' })).status, 409);
  const review = (await request('/merge-requests')).body.data[0], candidateId = created.body.data._id;
  const incomingArrival = review.incoming.sales_floor_received_at;
  assert.match(incomingArrival, /Z$/);
  assert.equal(review.incoming._id, candidateId);
  assert.notEqual(review.incomingSurvivorId, candidateId);
  const merged = await post(`/merge-requests/${review.id}/resolve`, { primaryId: review.incomingSurvivorId, candidateId, keepIncoming: true,
    confirmed: true, expectedUpdatedAt: review.updatedAt, reviewVersion: review.reviewVersion });
  assert.equal(merged.status, 200, merged.body.error);
  assert.equal(merged.body.data.name, 'Preferred buyer name');
  assert.equal(merged.body.data.sales_floor_received_at, incomingArrival);
  assert.equal(merged.body.data.source_refs[0].sales_floor_received_at, created.body.data.sales_floor_received_at);
  assert.equal(merged.body.data.email, 'incoming@example.test');
  assert.deepEqual(merged.body.data.alternate_emails, ['original@example.test']);
  assert.equal(records.leads.find(lead => String(lead._id) === candidateId).merged_into, review.incomingSurvivorId);
});

test('an incoming record already saved in Customer 360 survives without being recreated', async t => {
  const { request, records } = await api(t);
  const candidate = records.leads[0], site = candidate.dealership_name;
  Object.assign(candidate, { customer_phone: '+61412345678', customer_email: 'candidate@example.test', vehicle_model: 'Seal', stock_number: 'SM505' });
  const incoming = { _id: new ObjectId(), dealership_name: site, customer_name: 'Existing enquiry',
    customer_phone: '+61491000000', customer_email: '', status: 'following_up', vehicle_model: '' };
  records.leads.push(incoming);
  const proposed = await request(`/leads/${incoming._id}`, { method: 'PATCH', body: JSON.stringify({ customer_phone: '0412345678' }) });
  assert.equal(proposed.status, 409);
  const review = (await request('/merge-requests')).body.data[0];
  assert.ok(review.incomingIsSaved);
  assert.equal(review.incomingSurvivorId, String(incoming._id));
  const before = records.leads.length;
  const result = await request(`/merge-requests/${review.id}/resolve`, { method: 'POST', body: JSON.stringify({
    primaryId: review.incomingSurvivorId, candidateId: String(candidate._id), keepIncoming: true,
    confirmed: true, expectedUpdatedAt: review.updatedAt, reviewVersion: review.reviewVersion,
  }) });
  assert.equal(result.status, 200, result.body.error);
  assert.equal(records.leads.length, before);
  assert.equal(candidate.merged_into, String(incoming._id));
  assert.equal(result.body.data.phone, '+61491000000');
  assert.deepEqual(result.body.data.alternate_phones, ['+61412345678']);
  assert.equal(result.body.data.email, 'candidate@example.test');
  assert.equal(result.body.data.model, 'Seal');
  assert.equal(result.body.data.stock_number, 'SM505');
});

test('Dealer Principal dashboards and drilldowns isolate sites and financial data by management role', async t => {
  const { request, records, user } = await api(t), at = new Date(Date.now()-60000).toISOString();
  records.rooftops = [{name:'BYD South Morang'},{name:'South Morang Kia'},{name:'Booran Cheltenham'}];
  records.deals = [
    {_id:new ObjectId(),dealership:'BYD South Morang',lead_id:String(records.leads[0]._id),owner_id:String(user._id),status:'completed',completed_at:at,gross_cents:123400},
    {_id:new ObjectId(),dealership:'Booran Cheltenham',lead_id:String(records.leads[2]._id),status:'completed',completed_at:at,gross_cents:99999900},
  ];
  let response = await request('/dp/dashboard'); assert.equal(response.status,200,response.body.error);
  const cachedReports = require('../lib/dp/report').cache, reportsBeforeDrilldown = cachedReports.size;
  assert.equal(response.body.data.sales.units,1); assert.equal(response.body.data.sales.grossCents,123400);
  assert.equal(response.body.data._rows,undefined); assert.ok(!JSON.stringify(response.body).includes('99999900'));
  assert.equal((await request('/dp/dashboard?rooftop=Booran%20Cheltenham')).status,403);
  assert.equal((await request('/dp/drilldown?kind=sales&site=Booran%20Cheltenham')).status,403);
  assert.equal((await request('/dp/drilldown?kind=sales')).body.pagination.total,1);
  assert.equal((await request('/dp/drilldown?kind=sales&page=1&limit=5&search=unknown')).status,200);
  assert.equal(cachedReports.size,reportsBeforeDrilldown,'presentation filters reuse the same scoped report');
  for(const role of ['sales_consultant','contractor']) {user.role=role;assert.equal((await request('/dp/dashboard')).status,403);assert.equal((await request('/dp/drilldown?kind=inventory')).status,403);assert.equal((await request('/dp/sales/import',{method:'POST',body:'{"records":[]}'})).status,403);}
});

test('DP service observations are weighted, revision-protected, audited and safe to retry without duplicates', async t => {
  const { request, records } = await api(t), date = require('../lib/followup-policy').dayKey();
  const route='/dp/service-entry?rooftop=BYD%20South%20Morang';
  const input={dealership:'BYD South Morang',date,department:'Service',revision:0,requestId:'12345678-1234-4234-8234-123456789abc',csiPoints:900,csiResponses:10,productiveHours:9,availableHours:10,revenueCents:100000};
  const save=body=>request(route,{method:'PUT',body:JSON.stringify(body)});
  let response=await save(input);assert.equal(response.status,200,response.body.error);assert.equal(response.body.data.revision,1);
  response=await save(input);assert.equal(response.status,200);assert.equal(records.dp_service_entries.length,1);assert.equal(records.dp_service_entries[0].revision,1);
  assert.equal((await save({...input,csiPoints:901})).status,409);
  assert.equal((await save({...input,requestId:'22345678-1234-4234-8234-123456789abc'})).status,409);
  response=await save({...input,revision:1,requestId:'32345678-1234-4234-8234-123456789abc',csiPoints:910});assert.equal(response.status,200,response.body.error);assert.equal(records.dp_service_entries[0].history.length,1);
  const report=(await request('/dp/dashboard?rooftop=BYD%20South%20Morang')).body.data;
  assert.equal(report.service.csi,91);assert.equal(report.service.revenueCents,100000);assert.equal(report.service.technicianEfficiency,90);
  assert.equal((await request('/dp/service-entry?rooftop=BYD%20South%20Morang&date='+date+'&department=Service')).body.data.revision,2);
});

test('DP target settings, module configuration, custom KPI thresholds and site onboarding preserve access boundaries', async t => {
  const { request, records, user } = await api(t);
  const save=body=>request('/dp/settings?rooftop=BYD%20South%20Morang',{method:'PATCH',body:JSON.stringify(body)});
  let response=await save({revision:0,monthlyUnitsTarget:40,annualUnitsTarget:450,widgets:['sales','inventory','service'],customKpis:[{title:'Stock ceiling',metric:'stockUnits',direction:'below',target:5}]});
  assert.equal(response.status,200,response.body.error);assert.equal(response.body.data.revision,1);
  assert.equal((await save({revision:0,monthlyUnitsTarget:10})).status,409);
  const report=(await request('/dp/dashboard?rooftop=BYD%20South%20Morang')).body.data;assert.equal(report.sales.target,40);assert.equal(report.customKpis[0].metric,'stockUnits');
  assert.equal((await request('/dp/sites',{method:'POST',body:'{"name":"New Site"}'})).status,403);
  const previousSite=user.site;user.role='super_admin';response=await request('/dp/sites',{method:'POST',body:'{"name":"New Site"}'});assert.equal(response.status,201,response.body.error);
  assert.ok(records.rooftops.some(row=>row.name==='New Site'));assert.equal(user.site,previousSite);
});

test('DP sales imports reconcile by source reference, reject cross-site batches before writing and support cancelled corrections', async t => {
  const { request, records } = await api(t), at = new Date(Date.now()-60000).toISOString();
  const input={externalId:'DMS-fixture',site:'BYD South Morang',date:at,grossCents:45600,ownerName:'Fixture salesperson'};
  const post=records=>request('/dp/sales/import?rooftop=BYD%20South%20Morang',{method:'POST',body:JSON.stringify({records})});
  assert.equal((await post([input])).status,200);assert.equal((await post([input])).status,200);assert.equal(records.dp_sales_events.length,1);
  assert.equal((await post([input,{...input,site:'Booran Cheltenham'}])).status,403);assert.equal(records.dp_sales_events.length,1);
  assert.equal((await request('/dp/dashboard?rooftop=BYD%20South%20Morang')).body.data.sales.grossCents,45600);
  assert.equal((await post([{...input,status:'cancelled'}])).status,200);
  assert.equal((await request('/dp/dashboard?rooftop=BYD%20South%20Morang')).body.data.sales.units,0);
});

test('inventory quotes snapshot the advertised price, save private PDFs and follow customer ownership', async t => {
  const pdfs = [];
  const { request, records, user, token, baseUrl } = await api(t, { quotePdf: async html => {
    pdfs.push(html);
    return Buffer.from('%PDF-1.7\nquote fixture');
  } });
  const stock = records.vehicles[0], lead = records.leads[0], site = stock.rooftopName;
  Object.assign(stock, { advertisedPrice: 86717, year: 2026, make: 'BYD', model: 'Seal', vin: 'LGBF5AE00BR123456', vehicleCost: 72345, daysInStock: 123 });
  lead.owner_id = String(user._id);
  records.rooftops = [{ name: site, phone: '03 9000 0000', websiteUrl: 'https://dealer.example.test' }];
  const path = `/inventory/vehicles/${stock._id}/quotes`;
  const requestId = '7c202c1d-11d1-4b48-b604-b80663dc91a1';
  const appraisal = { _id: new ObjectId(), lead_id: String(lead._id), dealership: site, owner_id: lead.owner_id,
    workflow_status: 'valued', valuation_state: 'approved', submitted_for_valuation_at: '2026-12-01T03:00:00Z', revision: 2,
    rego: '2EZ9NB', make: 'Toyota', model: 'Kluger', valuation: { amount_cents: 2850000 } };
  records.appraisals = [appraisal, { ...appraisal, _id: new ObjectId(), lead_id: String(records.leads[1]._id) }];
  const photo = Buffer.from([255, 216, 1, 255, 217]).toString('base64');
  const body = { requestId, expectedPriceCents: 8671700, leadId: String(lead._id), notes: 'Quote for <winter> sale.',
    inclusions: [{ description: 'Registration and CTP', cents: 0 }, { description: 'Mats', cents: 30000 }],
    trade: { appraisalId: String(appraisal._id), allowanceCents: 1 },
    deposit: { cents: 100000, reference: 'private-receipt-reference', photos: [photo], received: true } };
  const post = (data, endpoint = path) => request(endpoint, { method: 'POST', body: JSON.stringify(data) });
  assert.equal((await post({ ...body, trade: { allowanceCents: 2850000 } })).status, 400);
  assert.equal((await post({ ...body, trade: { appraisalId: String(records.appraisals[1]._id) } })).status, 409);
  appraisal.valuation_state = 'awaiting_offers';
  assert.equal((await post(body)).status, 409);
  appraisal.valuation_state = 'approved';
  assert.equal((await post({ ...body, expectedPriceCents: 8671799 })).status, 409);
  assert.equal((await post({ ...body, leadId: String(records.leads[1]._id) })).status, 404);
  assert.equal((await post({ ...body, vehiclePhotos: ['PHN2Zz4='] })).status, 400);
  assert.equal((await post({ ...body, deposit: { cents: 10000000 } })).status, 400);
  assert.equal((await post(body, `/inventory/vehicles/${records.vehicles[2]._id}/quotes`)).status, 404);
  const created = await post(body); assert.equal(created.status, 201, created.body.error);
  const quote = created.body.data;
  assert.equal(quote.balanceCents, 5751700); assert.equal(quote.linked, true);
  assert.equal(records.vehicle_quotes.length, 1); assert.equal(records.vehicle_quotes[0].customer.name, lead.customer_name);
  assert.match(pdfs[0], /57,517\.00/);
  assert.equal((pdfs[0].match(/No photo available/g) || []).length, 2);
  assert.match(pdfs[0], /Quote for &lt;winter&gt; sale/);
  assert.doesNotMatch(pdfs[0], /private-receipt-reference|72345|72,345|Days in Stock|floorplan|holding cost/i);
  const getBytes = async (endpoint, auth = token) => fetch(`${baseUrl}${endpoint}`, { headers: { cookie: `booran_session=${auth}` } });
  const stored = await getBytes(`/quotes/${quote.id}/pdf?download=true`);
  assert.equal(stored.status, 200); assert.equal(stored.headers.get('content-type'), 'application/pdf');
  assert.match(stored.headers.get('content-disposition'), /^attachment; filename="Q-/);
  assert.equal(await stored.text(), '%PDF-1.7\nquote fixture');
  const receipt = await getBytes(`/quotes/${quote.id}/photos/deposit/0`); assert.equal(receipt.status, 200);
  assert.equal(Buffer.from(await receipt.arrayBuffer()).toString('base64'), photo);
  assert.equal((await request(`/leads/${lead._id}/quotes`)).body.data[0].id, quote.id);
  assert.equal((await request(path)).body.data.length, 0);
  stock.advertisedPrice = 90000;
  assert.equal((await post(body)).body.data.id, quote.id, 'retry restores the same quote without charging a changed stock price');
  assert.equal((await post({ ...body, notes: 'Edited issued quote' })).status, 409);
  assert.equal(pdfs.length, 1);
  const rep = { _id: new ObjectId(), name: 'New Sales Consultant', role: 'sales_consultant', site, email: 'rep@example.test', active: true };
  const repToken = 'b'.repeat(64); records.users.push(rep);
  records.sessions.push({ _id: createHash('sha256').update(repToken).digest('hex'), userId: rep._id, expiresAt: new Date(Date.now() + 3600000) });
  assert.equal((await getBytes(`/quotes/${quote.id}/pdf`, repToken)).status, 404);
  const assigned = await request(`/leads/${lead._id}/assignment`, { method: 'PATCH', body: JSON.stringify({ assigneeId: String(rep._id), expectedOwnerId: String(user._id) }) });
  assert.equal(assigned.status, 200, assigned.body.error);
  assert.equal((await getBytes(`/quotes/${quote.id}/pdf`, repToken)).status, 200);
  const unlinked = await post({ requestId: '7c202c1d-11d1-4b48-b604-b80663dc91a2', expectedPriceCents: 9000000 });
  assert.equal(unlinked.status, 201, unlinked.body.error);
  assert.equal((await request(path)).body.data[0].linked, false);
  assert.equal((await getBytes(`/quotes/${unlinked.body.data.id}/pdf`, repToken)).status, 404);
  user.role = 'contractor';
  assert.equal((await getBytes(`/quotes/${quote.id}/pdf`)).status, 403);
});

test('South Morang Hyundai quotes use the full dealership address when inventory only has the suburb', async t => {
  let rendered;
  const { request, records } = await api(t, { quotePdf: async html => {
    rendered = html;
    return Buffer.from('%PDF-1.7\nquote fixture');
  } });
  const stock = records.vehicles[0];
  Object.assign(stock, { rooftopName: 'South Morang Hyundai', advertisedPrice: 45000 });
  records.rooftops = [{ name: stock.rooftopName, location: 'South Morang, VIC' }];
  const result = await request(`/inventory/vehicles/${stock._id}/quotes`, {
    method: 'POST',
    body: JSON.stringify({ requestId: '7c202c1d-11d1-4b48-b604-b80663dc91a3', expectedPriceCents: 4500000 }),
  });
  assert.equal(result.status, 201, result.body.error);
  const address = '2A Oleander Dr, Mill Park VIC 3082, Australia';
  assert.equal(records.vehicle_quotes[0].brand.address, address);
  assert.ok(rendered.includes(`<p>${address}</p>`));
});

test('Sold prerequisites block incomplete and unassigned customers across individual, bulk and deal completion paths',async t=>{
 const {request,records,user,hooks}=await api(t),lead=records.leads[0],id=String(lead._id),site=lead.dealership_name;
 const valid={owner_id:String(user._id),customer_name:'Valid Buyer',customer_phone:'+61412345678',customer_email:'valid@example.test'};
 const patch=body=>request('/leads/'+id,{method:'PATCH',body:JSON.stringify(body)});
 Object.assign(lead,valid);lead.next_action={title:'Follow up',status:'open'};
 records.sales_tasks=[{_id:new ObjectId(),lead_id:id,dealership:site,status:'open'}];
 for(const [field,value,label] of [['owner_id',null,'assigned salesperson'],['customer_name','Anonymous Prospect','valid customer name'],['customer_phone','123','valid phone number'],['customer_email','','valid email address']]){
  Object.assign(lead,valid,{[field]:value});const response=await patch({status:'sold'});
  assert.equal(response.status,409,response.body.error);assert.ok(response.body.error.includes(label));assert.equal(lead.status,'new_lead');assert.equal(records.sales_tasks[0].status,'open');assert.equal(lead.next_action.status,'open');assert.equal(lead.sold_at,undefined);assert.equal(lead.stage_history,undefined);
 }
 Object.assign(lead,valid,{owner_id:String(new ObjectId())});assert.equal((await patch({status:'sold'})).status,409);
 Object.assign(lead,valid);user.active=false;assert.equal((await patch({status:'sold'})).status,401);user.active=true;
 const unavailable={_id:new ObjectId(),name:'Retired Rep',role:'sales_consultant',active:false,site};records.users.push(unavailable);lead.owner_id=String(unavailable._id);assert.equal((await patch({status:'sold'})).status,409);
 Object.assign(lead,valid);const incomplete={...lead,_id:new ObjectId(),customer_name:'Incomplete Buyer',customer_email:'',owner_id:null};records.leads.push(incomplete);
 let result=await request('/leads/bulk-status',{method:'POST',body:JSON.stringify({leadIds:[id,String(incomplete._id)],status:'sold'})});
 assert.equal(result.status,200);assert.deepEqual(result.body.data.updated,[id]);assert.equal(result.body.data.errors.length,1);assert.equal(incomplete.status,'new_lead');assert.equal(lead.status,'sold');
 lead.status='following_up';lead.customer_email='';const deal={_id:new ObjectId(),lead_id:id,dealership:site,status:'registered',owner_id:String(user._id),stockNumber:'S1',stock_key:String(records.vehicles[0]._id)};records.deals=[deal];
 result=await request(`/deals/${deal._id}/status`,{method:'PATCH',body:'{"status":"completed"}'});assert.equal(result.status,409,result.body.error);assert.equal(deal.status,'registered');assert.equal(deal.completed_at,undefined);assert.equal(lead.status,'following_up');assert.equal(records.vehicles[0].status,'In Stock');
 // A valid simultaneous contact correction is checked together with the requested sale.
 result=await patch({status:'sold',customer_email:valid.customer_email});assert.equal(result.status,200,result.body.error);assert.equal(result.body.data.sale_readiness.ready,true);
 lead.status='following_up';Object.assign(lead,valid);hooks.beforeRead=async name=>{if(name==='users')lead.customer_email='';};
 result=await patch({status:'sold'});assert.equal(result.status,409);assert.match(result.body.error,/changed/);assert.equal(lead.status,'following_up');delete hooks.beforeRead;
 const before=records.leads.length;result=await request('/leads',{method:'POST',body:JSON.stringify({name:'New Buyer',dealership_name:site,status:'sold',phone:'0412345999'})});assert.equal(result.status,409);assert.equal(records.leads.length,before);
 result=await request('/leads',{method:'POST',body:JSON.stringify({name:'New Buyer',dealership_name:site,status:'sold',phone:'0412345999',email:'new@example.test',sold_mark:{name:'Untrusted Input'}})});
 assert.equal(result.status,201,result.body.error);assert.deepEqual(result.body.data.sold_mark,{user_id:String(user._id),name:user.name,at:result.body.data.sold_at});
});

test('direct Sold changes on older prospects appear in daily Sold counts and the matching drilldown', async t => {
  const { request, records, user } = await api(t), lead = records.leads[0];
  Object.assign(lead, { owner_id: String(user._id), customer_phone:'+61412345678',customer_email:'buyer@example.test',created_at: '2020-01-01T00:00:00Z' });
  const updated = await request(`/leads/${lead._id}`, { method: 'PATCH', body: JSON.stringify({ status: 'sold' }) });
  assert.equal(updated.status, 200, updated.body.error); assert.ok(lead.sold_at);
  const summary = await request('/daily-traffic'); assert.equal(summary.status, 200, summary.body.error);
  assert.equal(summary.body.data.summary.counts.sales, 1);
  const sales = await request('/daily-traffic/actions?metric=sales');
  assert.equal(sales.body.pagination.total, 1); assert.equal(sales.body.data[0].leadId, String(lead._id));
  records.deals = [{ _id: new ObjectId(), lead_id: String(lead._id), owner_id: String(user._id), dealership: lead.dealership_name, status: 'completed', completed_at: lead.sold_at }];
  require('../lib/daily-traffic').trafficCache.clear();
  assert.equal((await request('/daily-traffic')).body.data.summary.counts.sales, 1);
});

test('Walk-In and Phone source tags persist and filter alongside existing sources for salesperson intake', async t => {
  const { request, records, user } = await api(t); user.role = 'sales_consultant';
  for (const [index, source] of ['Walk-in Showroom', 'Phone', 'Nextgate', 'Connex'].entries()) {
    const result = await request('/prospects', { method: 'POST', body: JSON.stringify({ name: 'Source fixture ' + index, customer_phone: '+6140011122' + index, dealership_name: 'BYD South Morang', source }) });
    assert.equal(result.status, 201, result.body.error); assert.equal(result.body.data.source, source);
    const saved = records.leads.find(lead => String(lead._id) === result.body.data._id);
    assert.equal(saved.source, source); assert.equal(saved.owner_id, String(user._id));
    const filtered = await request('/leads?source=' + encodeURIComponent(source));
    assert.equal(filtered.body.pagination.total, 1); assert.equal(filtered.body.data[0].source, source);
  }
});

test('manager note additions and edits notify the current salesperson once and maintain independent reads and edit history', async t => {
  const { request, records } = await api(t), lead = records.leads[0];
  const rep = { _id: new ObjectId(), name: 'Fixture rep', email: 'rep@example.test', role: 'sales_consultant', site: lead.dealership_name, active: true };
  records.users.push(rep); lead.owner_id = String(rep._id);
  const token = 'b'.repeat(64); records.sessions.push({ _id: createHash('sha256').update(token).digest('hex'), userId: rep._id, expiresAt: new Date(Date.now() + 3600000) });
  const asRep = { cookie: 'booran_session=' + token };
  const add = { note: 'Manager instructions', requestId: '11111111-1111-4111-8111-111111111111' };
  const path = `/leads/${lead._id}/notes`;
  let result = await request(path, { method: 'POST', body: JSON.stringify(add) }); assert.equal(result.status, 200);
  assert.equal((await request(path, { method: 'POST', body: JSON.stringify(add) })).status, 200);
  assert.equal(records.sales_alerts.filter(alert => alert.kind === 'manager_note').length, 1);
  const feedPath = '/lead-alerts?kind=manager_note&unread=true';
  let feed = await request(feedPath, { headers: asRep }); assert.equal(feed.body.pagination.total, 1);
  const alertId = feed.body.data[0]._id;
  assert.equal((await request(`/lead-alerts/${alertId}/read`, { method: 'PATCH', body: '{}', headers: asRep })).status, 200);
  assert.equal((await request(feedPath, { headers: asRep })).body.pagination.total, 0);
  assert.equal((await request(feedPath)).body.pagination.total, 1, 'manager read state remains independent');
  const noteId = result.body.data.diary_entries[0].id;
  const edit = { note: 'Updated manager instructions', expectedNote: add.note, requestId: '22222222-2222-4222-8222-222222222222' };
  result = await request(`${path}/${noteId}`, { method: 'PATCH', body: JSON.stringify(edit) }); assert.equal(result.status, 200, result.body.error);
  assert.equal((await request(`${path}/${noteId}`, { method: 'PATCH', body: JSON.stringify(edit) })).status, 200);
  assert.equal(lead.diary_entries[0].edits[0].note, add.note); assert.equal(lead.diary_entries[0].edits.length, 1);
  assert.equal(records.sales_alerts.filter(alert => alert.kind === 'manager_note').length, 2);
  assert.equal((await request(`${path}/${noteId}`, { method: 'PATCH', headers: asRep, body: JSON.stringify(edit) })).status, 403);
  assert.equal((await request(`${path}/${noteId}`, { method: 'PATCH', body: JSON.stringify({ ...edit, requestId: '33333333-3333-4333-8333-333333333333' }) })).status, 409);
  await request(`/leads/${lead._id}`, { method: 'PATCH', body: JSON.stringify({ notes: 'Updated profile notes' }) });
  assert.equal(records.sales_alerts.filter(alert => alert.kind === 'manager_note').length, 3);
});

test('daily diary exposes carry-forward work to its salesperson and manager and hides closed and out-of-scope work', async t => {
  const { request, records, user } = await api(t), lead = records.leads[0], id = String(user._id);
  Object.assign(lead, { owner_id: id, created_at: '2020-01-01T00:00:00Z' });
  const task = { _id: new ObjectId(), dealership: lead.dealership_name, lead_id: String(lead._id), assignee_id: id, title: 'Overdue diary fixture', due_at: '2020-01-01T00:00:00Z', createdAt: '2020-01-01T00:00:00Z', status: 'open' };
  records.sales_tasks = [task, { ...task, _id: new ObjectId(), dealership: 'Booran Cheltenham', lead_id: String(records.leads[2]._id) }];
  let result = await request('/daily-traffic/diary?member=' + id); assert.equal(result.status, 200, result.body.error);
  assert.equal(result.body.pagination.total, 1); assert.equal(result.body.data[0].carriedForward, true);
  assert.equal(result.body.data[0].originalDueAt, task.due_at);
  user.role = 'sales_consultant';
  assert.equal((await request('/daily-traffic/diary?member=' + id)).body.pagination.total, 1);
  assert.equal((await request('/daily-traffic/diary?member=' + new ObjectId())).status, 404);
  lead.status = 'lost'; lead.loss_review = { status: 'approved' }; require('../lib/daily-traffic').trafficCache.clear();
  assert.equal((await request('/daily-traffic/diary?member=' + id)).body.pagination.total, 0);
  assert.equal((await request('/sales-tasks?status=open')).body.pagination.total, 0);
  assert.equal((await request(`/sales-tasks/${task._id}`, { method: 'PATCH', body: '{"status":"open"}' })).status, 409);
});

test('internal drives retain start/finish history, reject conflicting retries and enforce scope', async t => {
  const { request, records, user } = await api(t), lead = records.leads[0];
  lead.owner_id = String(user._id);
  const appraisal = { _id: new ObjectId(), lead_id: String(lead._id), dealership: lead.dealership_name,
    owner_id: String(user._id), workflow_status: 'ready', revision: 0, offers: [{ amount_cents: 123 }] };
  records.appraisals = [appraisal];
  const base = `/leads/${lead._id}/appraisals/${appraisal._id}/drives`;
  const post = (path, body) => request(path, { method: 'POST', body: JSON.stringify(body) });
  const body = { requestId: 'drive-fixture-123456789', odometer: 100, notes: 'Before drive' };
  assert.equal((await post(base, body)).status, 201);
  assert.equal((await post(base, body)).status, 200);
  assert.equal(appraisal.internal_drives.length, 1);
  assert.equal((await post(base, { ...body, odometer: 101 })).status, 409);
  assert.equal((await post(base, { ...body, requestId: 'another-drive-123456789' })).status, 409);
  const finish = `${base}/${body.requestId}/finish`;
  assert.equal((await post(finish, { odometer: 99 })).status, 400);
  assert.equal((await post(finish, { odometer: 110, notes: 'Returned' })).status, 200);
  assert.equal((await post(finish, { odometer: 110, notes: 'Returned' })).status, 200);
  assert.equal((await post(finish, { odometer: 111, notes: 'Returned' })).status, 409);
  assert.equal(appraisal.internal_drives[0].distance_km, 10);
  assert.equal(appraisal.internal_drives[0].driver, user.name);
  assert.ok(appraisal.internal_drives[0].ended_at);
  user.role = 'sales_consultant';
  assert.equal((await post(finish, { odometer: 110, notes: 'Returned' })).body.data.offers, undefined);
  appraisal.dealership = 'Booran Cheltenham';
  assert.equal((await post(base, body)).status, 404);
  user.role = 'contractor';
  assert.equal((await request('/inspection-services')).status, 403);
});

test('deal appraisal linking is automatic only when unambiguous, preserves financial privacy and locks after contract', async t => {
  const { request, records, user } = await api(t), lead = records.leads[0];
  lead.owner_id = String(user._id);
  const common = { lead_id: String(lead._id), dealership: lead.dealership_name, owner_id: String(user._id), workflow_status: 'ready', ppsr: { status: 'clear' } };
  records.appraisals = [{ ...common, _id: new ObjectId() }];
  const create = body => request(`/leads/${lead._id}/deals`, { method: 'POST', body: JSON.stringify({ vin: 'KM8J33A41GU123456', ...body }) });
  let result = await create({}); assert.equal(result.status, 201, result.body.error);
  assert.equal(result.body.data.appraisal_id, String(records.appraisals[0]._id));
  assert.equal(result.body.data.appraisal_ppsr.status, 'clear');
  records.appraisals.push({ ...common, _id: new ObjectId() });
  assert.equal((await create({})).status, 409);
  assert.equal((await create({ withoutAppraisal: true })).body.data.appraisal_id, null);
  const deal = records.deals[0]; deal.cost_cents = 100; deal.gross_cents = 10;
  const change = body => request(`/leads/${lead._id}/deals/${deal._id}/appraisal`, { method: 'PATCH', body: JSON.stringify(body) });
  user.role = 'sales_consultant'; user.viewCost = false;
  result = await change({ appraisalId: String(records.appraisals[1]._id), revision: 0 });
  assert.equal(result.status, 200, result.body.error); assert.equal(result.body.data.cost_cents, undefined);
  assert.equal((await change({ appraisalId: String(records.appraisals[0]._id), revision: 0 })).status, 409);
  deal.contract = { reference: 'Already signed' };
  assert.equal((await change({ appraisalId: String(records.appraisals[0]._id), revision: 1 })).status, 409);
});

test('signed contracts require manager and same-customer private attachment, retain appraisal and reject replacement', async t => {
  const { request, records, user } = await api(t), lead = records.leads[0];
  lead.owner_id = String(user._id);
  const deal = { _id: new ObjectId(), lead_id: String(lead._id), dealership: lead.dealership_name, owner_id: String(user._id), status: 'registered', appraisal_id: new ObjectId() };
  records.deals = [deal];
  const file = { _id: new ObjectId(), lead_id: String(lead._id), dealership_name: lead.dealership_name, status: 'ready', visibility: 'private', purpose: 'contract', content_type: 'application/pdf', name: 'signed.pdf' };
  records.message_media = [file];
  const path = `/leads/${lead._id}/deals/${deal._id}/contract`;
  const body = { requestId: 'contract-fixture-123456789', signedAt: '2026-01-01T00:00:00Z', reference: 'SIGNED-1', mediaId: String(file._id) };
  const post = body => request(path, { method: 'POST', body: JSON.stringify(body) });
  user.role = 'sales_consultant'; assert.equal((await post(body)).status, 403);
  user.role = 'manager'; file.visibility = 'public'; assert.equal((await post(body)).status, 404);
  file.visibility = 'private';
  let result = await post(body); assert.equal(result.status, 201, result.body.error);
  assert.equal(result.body.data.contract.appraisal_id, String(deal.appraisal_id));
  assert.equal((await post(body)).status, 200);
  assert.equal((await post({ ...body, reference: 'Replacement' })).status, 409);
  assert.equal(deal.contract.reference, 'SIGNED-1');
  const { validateMedia } = require('../lib/media-storage');
  assert.throws(() => validateMedia({ name: 'public.pdf', content_type: 'application/pdf', size: 10 }));
  assert.equal(validateMedia({ name: 'signed.pdf', content_type: 'application/pdf', size: 10, visibility: 'private', purpose: 'contract' }).content_type, 'application/pdf');
});

test('appraisal centre enforces dealership and consultant boundaries, preserves offers on update and rejects stale decisions', async t => {
  const { request, records, user } = await api(t);
  const lead = records.leads[0], id = new ObjectId();
  records.appraisals = [{ _id: id, lead_id: String(lead._id), dealership: lead.dealership_name, owner_id: String(user._id), rego: 'ABC123', revision: 0, workflow_status: 'ready', offers: [], offer_requests: [], createdAt: new Date().toISOString() },
    { _id: new ObjectId(), dealership: 'Booran Cheltenham', rego: 'PRIVATE', owner_id: 'other', source_snapshot: { secret: true } }];
  const post = (path, body) => request(path, { method: 'POST', body: JSON.stringify(body) });
  const base = `/appraisals/${id}`;
  const partner = await post('/appraisal-partners', { dealership: lead.dealership_name, kind: 'wholesaler', name: 'Fixture wholesale', email: 'buyer@example.test' });
  assert.equal(partner.status, 201, partner.body.error);
  const partnerId = String(partner.body.data._id);
  assert.equal((await post('/appraisal-partners', { dealership: 'Booran Cheltenham', kind: 'dealer', name: 'Other site' })).status, 403);
  assert.equal((await request('/appraisals')).body.pagination.total, 1);
  assert.equal((await request(`/appraisals/${records.appraisals[1]._id}`)).status, 404);
  assert.equal((await post(base + '/offer-requests', { partnerId })).status, 201);
  assert.equal((await post(base + '/offer-requests', { partnerId })).status, 200);
  assert.equal(records.appraisals[0].offer_requests.length, 1);
  const offer = { requestId: 'a'.repeat(36), partnerId, amountCents: 1200000, notes: 'Inspected by buyer' };
  assert.equal((await post(base + '/offers', offer)).status, 201);
  assert.equal((await post(base + '/offers', offer)).status, 200);
  assert.equal(records.appraisals[0].offers.length, 1);
  assert.equal((await post(base + '/offers', { ...offer, amountCents: 0 })).status, 409);
  assert.equal((await post(base + '/final-offer', { offerId: offer.requestId, revision: 0 })).status, 409);
  const revision = records.appraisals[0].revision;
  const final = await post(base + '/final-offer', { offerId: offer.requestId, revision });
  assert.equal(final.status, 200, final.body.error);
  assert.equal(final.body.data.final_offer.amount_cents, 1200000);
  assert.equal(final.body.data.workflow_status, 'valued');
  user.role = 'sales_consultant';
  const visible = await request(base); assert.equal(visible.status, 200);
  assert.equal(visible.body.data.offers, undefined); assert.equal(visible.body.data.final_offer, undefined);
  assert.equal((await post(base + '/offers', offer)).status, 403);
  lead.owner_id = String(user._id);
  const history = await request(`/leads/${lead._id}/workflows`); assert.equal(history.status, 200, history.body.error); assert.equal(history.body.data.appraisals[0].offers, undefined);
  records.appraisals[0].owner_id = 'other'; assert.equal((await request(base)).status, 404);
  user.role = 'contractor'; assert.equal((await request('/appraisals')).status, 403);
});

test('legacy archive requires a manager, strips raw snapshots from lists and never crosses dealerships', async t => {
  const { request, records, user } = await api(t);
  records.iappraise_archive = [
    { _id: new ObjectId(), dealership: 'South Morang Kia', kind: 'appraisal', source_id: 'A1', raw: { arbitrary: 'preserved' }, media: [] },
    { _id: new ObjectId(), dealership: 'Booran Cheltenham', kind: 'dealer', raw: { private: true }, media: [] },
  ];
  const result = await request('/iappraise/archive'); assert.equal(result.body.data.length, 1); assert.equal(result.body.data[0].raw, undefined);
  assert.equal((await request(`/iappraise/archive/${records.iappraise_archive[0]._id}`)).body.data.raw.arbitrary, 'preserved');
  assert.equal((await request(`/iappraise/archive/${records.iappraise_archive[1]._id}`)).status, 404);
  user.role = 'sales_consultant'; assert.equal((await request('/iappraise/archive')).status, 403);
});

test('customer alert categories combine with account scope and reject unsupported categories', async t => {
  const { request, records, user } = await api(t);
  records.sales_alerts = [
    { _id: 'buyer', dealership: 'South Morang Kia', kind: 'high_buyer', owner_id: String(user._id) },
    { _id: 'risk', dealership: 'South Morang Kia', kind: 'high_risk', owner_id: String(user._id) },
    { _id: 'outside', dealership: 'Booran Cheltenham', kind: 'high_buyer', owner_id: 'other' },
  ];
  const result = await request('/lead-alerts?kind=high_buyer');
  assert.equal(result.status, 200); assert.equal(result.body.pagination.total, 1); assert.equal(result.body.data[0]._id, 'buyer');
  assert.equal((await request('/lead-alerts?kind=invalid')).status, 400);
  user.role = 'contractor'; assert.equal((await request('/lead-alerts')).status, 403);
});

const read = (record, field) => field.split('.').reduce((value, key) => Array.isArray(value) ? value.flatMap(item => item?.[key] === undefined ? [] : item[key]) : value?.[key], record);

const connexFixture = (extra = {}) => ({ recordId: '006TJ000013YBI9YAO', dealership: 'South Morang Hyundai', dealerCode: 'H3752V',
  opportunityName: 'RYI-fixture', name: 'Connex Fixture Customer', stage: 'Distributed', createdAt: '2026-11-10T09:00:00Z', ...extra });

test('CRM report and drill-downs share dealership/owner filters and store aggregate trends without customer details',async t=>{
 const {request,records,user}=await api(t),created=new Date(Date.now()-3600000).toISOString();
 for(const lead of records.leads){lead.created_at=created;lead.status='new_lead';lead.customer_phone='+61400000000';}
 records.leads[0].owner_id=String(user._id);records.leads[1].owner_id='other';
 let response=await request('/crm/report');assert.equal(response.status,200,response.body.error);assert.equal(response.body.data.metrics.leads,2);
 assert.equal((await request('/crm/report/leads?filter=leads')).body.pagination.total,2);
 assert.equal(records.crm_report_snapshots.length,1);assert.equal(records.crm_report_snapshots[0].customer_name,undefined);
 response=await request('/crm/report?rooftop=BYD%20South%20Morang');assert.equal(response.body.data.metrics.leads,1);
 assert.equal((await request('/crm/report?from=2026-01-01&to=2026-11-20')).status,400);
 user.role='sales_consultant';assert.equal((await request('/crm/report')).body.data.metrics.leads,1);
 assert.equal((await request('/crm/report/leads?filter=active')).body.pagination.total,1);
 assert.equal((await request('/crm/report?staff='+user._id)).status,403);
 user.role='contractor';assert.equal((await request('/crm/report')).status,403);assert.equal((await request('/crm/report/leads')).status,403);
});
test('CRM actions are audited, scoped, idempotent and preserve contact evidence and loss/sale workflows',async t=>{
 const {request,records,user}=await api(t),lead=records.leads[0];lead.created_at=new Date(Date.now()-3600000).toISOString();lead.owner_id=String(user._id);
 const path='/crm/leads/'+lead._id,post=(suffix,body)=>request(path+suffix,{method:'POST',body:JSON.stringify(body)});
 const body={revision:null,requestId:'12345678-1234-1234-1234-123456789abc',channel:'call',outcome:'no_answer',notes:'No answer.'};
 assert.equal((await post('/contact',body)).status,200);assert.equal((await post('/contact',body)).status,200);assert.equal(lead.crm_contacts.length,1);
 assert.equal((await post('/contact',{...body,notes:'Different'})).status,409);
 let report=(await request('/crm/report')).body.data;assert.equal(report.metrics.contacted,0);assert.equal(report.metrics.firstResponse.samples,1);
 const connected={...body,revision:1,requestId:'22345678-1234-1234-1234-123456789abc',outcome:'connected',notes:'Customer answered.'};
 assert.equal((await post('/contact',connected)).status,200);report=(await request('/crm/report')).body.data;assert.equal(report.metrics.contacted,1);
 const row=(await request('/crm/report/leads?filter=active')).body.data.find(row=>row.lead._id===String(lead._id));
 const handled={revision:row.revision,key:row.key,requestId:'32345678-1234-1234-1234-123456789abc',notes:'Resolved the customer question.'};
 assert.equal((await post('/handled',handled)).status,200);
 assert.equal((await request('/crm/report/leads')).body.data.some(row=>row.lead._id===String(lead._id)),false);
 assert.equal((await request('/crm/report/leads?handled=true')).body.data.some(row=>row.lead._id===String(lead._id)),true);
 assert.equal((await post('/stage',{revision:lead.process_revision,requestId:'42345678-1234-1234-1234-123456789abc',status:'sold',notes:'Sale'})).status,400);
 user.role='sales_consultant';assert.equal((await post('/step-in',{...handled,revision:lead.process_revision})).status,403);
 assert.equal((await request('/crm/leads/'+records.leads[2]._id+'/contact',{method:'POST',body:JSON.stringify(body)})).status,404);
 user.role='manager';
 assert.equal((await post('/step-in',{revision:lead.process_revision,requestId:'52345678-1234-1234-1234-123456789abc',notes:'Manager reviewing the concern.'})).status,200);
 assert.equal(lead.owner_id,String(user._id));assert.equal(records.sales_alerts[0].kind,'manager_intervention');
});
test('CRM appointment outcomes reject future attendance and foreign sales, then link the right attended appointment',async t=>{
 const {request,records,user}=await api(t),lead=records.leads[0],id=new ObjectId();lead.owner_id=String(user._id);
 records.appointments=[{_id:id,leadId:String(lead._id),dealership:lead.dealership_name,consultant_id:String(user._id),status:'Booked',type:'Test Drive',createdAt:new Date(Date.now()-3600000).toISOString(),when:new Date(Date.now()+3600000).toISOString()}];
 const change=status=>request('/crm/appointments/'+id,{method:'PATCH',body:JSON.stringify({status})});
 assert.equal((await change('Completed')).status,409);assert.equal((await change('Confirmed')).status,200);
 records.appointments[0].when=new Date(Date.now()-60000).toISOString();
 assert.equal((await change('Completed')).status,200);assert.ok(records.appointments[0].shown_at);
 assert.equal((await change('Completed')).status,200);assert.equal((await change('Cancelled')).status,409);
 const deal={_id:new ObjectId(),lead_id:String(lead._id),dealership:lead.dealership_name,status:'completed',createdAt:new Date().toISOString(),completed_at:new Date(Date.now()+100).toISOString()};
 records.deals=[deal];
 const link=()=>request('/crm/deals/'+deal._id+'/appointment',{method:'POST',body:JSON.stringify({appointmentId:String(id)})});
 user.role='sales_consultant';assert.equal((await link()).status,403);
 user.role='manager';assert.equal((await link()).status,200);assert.equal(deal.appointment_id,String(id));
 deal.lead_id=String(records.leads[1]._id);assert.equal((await link()).status,409);
});
function tradeEnvironment(t, extra = {}) {
  const values = { TRADE_IN_TOKEN_SECRET: 'test-only-signing-secret-123456789012345', TRADE_IN_PUBLIC_URL: 'https://example.test', TRADE_IN_SEND_ENABLED: 'true', ...extra };
  const before = Object.fromEntries(Object.keys(values).map(key => [key,process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => { for (const [key,value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
function tradeSource(records, lead) {
  const now = new Date().toISOString(), since = new Date(Date.now()-3600000).toISOString();
  records.integration_sync = [{ _id:'trade-in:settings:'+lead.dealership_name.toLowerCase(), kind:'trade_in_settings', dealership:lead.dealership_name, enabled_at:since,
    settings:{enabled:true,postSale:true,lostLead:true,service:true,channels:['sms']} }];
  const deal = { _id:new ObjectId(),lead_id:String(lead._id),dealership:lead.dealership_name,status:'completed',trade_in_status:'none',completed_at:now };
  records.deals = [deal];
  lead.customer_phone = '+61400000001';
  return deal;
}
test('trade invitations send once across workers, exclude trades and respect the shared contact cap', async t => {
  tradeEnvironment(t);
  let sends=0;
  const { app,records,user,request } = await api(t,{sms:{configured:()=>true,sendSms:async () => { sends++; return {status:'queued',provider_message_id:'fixture'}; }}});
  const lead=records.leads[0]; lead.owner_id=String(user._id);
  const deal=tradeSource(records,lead);
  records.deals.push({...deal,_id:new ObjectId(),appraisal_id:new ObjectId()});
  await Promise.all([app.locals.tradeIns.sweep(),app.locals.tradeIns.sweep()]);
  await app.locals.tradeIns.sweep();
  assert.equal(sends,1); assert.equal(records.trade_in_opportunities.length,1);
  assert.equal(records.trade_in_opportunities[0].channels.sms,'sent');
  records.deals.push({...deal,_id:new ObjectId(),trade_in_checked:false});
  await app.locals.tradeIns.sweep();
  assert.equal(sends,1); assert.equal(records.trade_in_opportunities[1].channels.sms,'suppressed');
  user.role='sales_consultant';
  assert.equal((await request('/trade-in/opportunities')).body.data.length,2);
  assert.equal((await request('/trade-in/settings?rooftop='+encodeURIComponent(lead.dealership_name))).status,403);
  lead.owner_id='another'; records.trade_in_opportunities.forEach(row => row.owner_id='another');
  assert.equal((await request('/trade-in/opportunities')).body.data.length,0);
});
test('trade provider ambiguity, global pause and opt-out never automatically replay an SMS', async t => {
  tradeEnvironment(t,{TRADE_IN_SEND_ENABLED:'false'});
  let sends=0;
  const {app,records}=await api(t,{sms:{configured:()=>true,sendSms:async () => { sends++; throw new Error('Provider response interrupted'); }}});
  const lead=records.leads[0]; tradeSource(records,lead);
  await app.locals.tradeIns.sweep(); assert.equal(sends,0);
  process.env.TRADE_IN_SEND_ENABLED='true';
  await app.locals.tradeIns.sweep(); await app.locals.tradeIns.sweep();
  assert.equal(sends,1); assert.equal(records.trade_in_opportunities[0].channels.sms,'unknown');
  assert.equal(records.customer_messages[0].status,'unknown');
  lead.booran_opted_out=true;
  records.deals.push({...records.deals[0],_id:new ObjectId(),trade_in_checked:false});
  await app.locals.tradeIns.sweep();
  assert.equal(records.trade_in_opportunities.length,1);
});
test('trade lost triggers send both channels once across independent workers and co-located state', async t => {
  tradeEnvironment(t);
  const {records,user}=await api(t);
  const lead=records.leads[0]; tradeSource(records,lead); records.deals=[];
  lead.owner_id=String(user._id); lead.customer_email='fixture@example.test'; lead.status='lost';
  lead.loss_review={id:'loss-review-one',reviewed_at:new Date().toISOString(),status:'approved'};
  records.integration_sync[0].settings.channels=['sms','email'];
  const {withLeadState}=require('../lib/lead-state'), {createTradeInService}=require('../lib/trade-in-opportunities');
  const raw=fixtureDb(records);
  const db=withLeadState({...raw,collection:name=>({...raw.collection(name),createIndexes:async()=>[]})},'shared_state');
  // Move the dealership configuration into the same physical collection.
  const config=records.integration_sync[0];
  records.shared_state=[{...config,_id:'gs:integration_sync:'+config._id,gs_state_kind:'integration_sync'}];
  let sms=0,email=0;
  const options={sms:{configured:()=>true,sendSms:async()=>{sms++;return {status:'queued'};}},email:async()=>{email++;}};
  const first=createTradeInService(async()=>db,options),second=createTradeInService(async()=>db,options);
  await Promise.all([first.sweep(),second.sweep()]); await second.sweep();
  assert.equal(sms,1); assert.equal(email,1);
  const rows=await db.collection('trade_in_opportunities').find({}).toArray();
  assert.equal(rows.length,1); assert.match(rows[0]._id,/^[a-f0-9]{64}$/);
  assert.equal(rows[0].channels.sms,'sent'); assert.equal(rows[0].channels.email,'sent');
});
test('trade service feed authenticates, scopes and updates the same booking on cancellation', async t => {
  tradeEnvironment(t,{TRADE_IN_SERVICE_WEBHOOK_SECRET:'test-only-service-secret-123456789012345',TRADE_IN_SERVICE_SITES:'BYD South Morang'});
  const {request,records}=await api(t),lead=records.leads[0];
  const path='/webhooks/trade-in/service-bookings';
  const body={reference:'FEED-123',dealership:lead.dealership_name,leadId:String(lead._id),startsAt:'2026-12-01T09:00:00+11:00'};
  const post=(body,secret=process.env.TRADE_IN_SERVICE_WEBHOOK_SECRET)=>request(path,{method:'POST',headers:{cookie:'',authorization:'Bearer '+secret},body:JSON.stringify(body)});
  assert.equal((await post(body,'wrong')).status,403);
  assert.equal((await post({...body,dealership:'Booran Cheltenham'})).status,403);
  assert.equal((await post(body)).status,201);
  assert.equal((await post({...body,leadId:undefined,status:'cancelled'})).status,201);
  assert.equal(records.service_bookings.length,1); assert.equal(records.service_bookings[0].status,'cancelled');
});
test('trade lookup returns PPSR and WOVR together before a customer is selected and saves the same checks', async t => {
  const providerUrl = 'https://ppsr.example.test/lookup';
  const infoagent = require('../lib/infoagent');
  const vin = '6T9P01V97PANA4001';
  let ppsrRequests = 0;
  tradeEnvironment(t, { PPSR_URL: providerUrl, PPSR_TOKEN: 'test-only' });
  t.mock.method(infoagent, 'isConfigured', () => true);
  const report = { responseCode: 'SUCCESS', vehicles: [{ extendedData: { cylinders: 4, providerSpecific: { code: 'full-fixture' } } }] };
  t.mock.method(infoagent, 'lookupVehicle', async ({ rego, includeReport }) => ({
    rego, vin, make: 'Ford', model: 'Test', year: 2021, wovr_status: 'recorded', riskFlags: { isWrittenOff: true },
    ...(includeReport ? { vehicle_report: report, vehicle_specifications: { numberOfCylinders: 4 } } : {}),
  }));
  t.mock.method(infoagent, 'lookupByVin', async () => null);
  const fetchRequest = global.fetch;
  t.mock.method(global, 'fetch', async (url, options) => {
    if (url !== providerUrl) return fetchRequest(url, options);
    assert.equal(JSON.parse(options.body).vin, vin);
    assert.ok(options.headers['Idempotency-Key']);
    ppsrRequests++;
    return Response.json({ status: 'encumbered', reference: 'FIXTURE-123' });
  });
  const { request, records } = await api(t);
  const post = (path, body, options = {}) => request(path, { method: 'POST', body: JSON.stringify(body), ...options });
  const path = '/appraisals/vehicle-lookup';
  assert.equal((await post(path, { rego: 'TEST01', state: 'VIC' }, { headers: { cookie: '' } })).status, 401);
  const lookup = await post(path, { rego: 'TEST01', state: 'VIC' });
  assert.equal(lookup.status, 200, lookup.body.error);
  assert.equal(lookup.body.data.vin, vin);
  assert.equal(lookup.body.data.wovr_status, 'recorded');
  assert.equal(lookup.body.data.ppsr.status, 'encumbered');
  assert.equal(lookup.body.data.vehicle_report, undefined);
  assert.equal(lookup.body.data.vehicle_specifications.numberOfCylinders, 4);
  assert.equal((await post(path, { rego: 'TEST01', state: 'VIC' })).body.data.ppsr.reference, 'FIXTURE-123');
  assert.equal(ppsrRequests, 1);

  const lead = records.leads[0];
  const sections = ['front', 'right', 'rear', 'left', 'interior', 'odometer', 'damage', 'tyres'];
  records.message_media = sections.map(section => ({ _id: new ObjectId(), lead_id: String(lead._id), dealership_name: lead.dealership_name,
    name: `${section}.jpg`, status: 'ready', visibility: 'private', purpose: 'inspection', content_type: 'image/jpeg' }));
  const walkaround = sections.map((section, i) => ({ section, photoIds: [String(records.message_media[i]._id)] }));
  const submission = {
    vin, make: 'Ford', model: 'Test', year: 2021, odometer: 82000, submitForValuation: true,
    requestId: '71234567-7654-4321-8912-241234567890', vehicle_report: { forged: true },
  };
  const target = `/leads/${lead._id}/appraisals`;
  assert.equal((await post(target, { ...submission, walkaround: walkaround.slice(0, 7) })).status, 400);
  assert.equal((await post(target, { ...submission, walkaround: walkaround.map(item => ({ ...item, photoIds: walkaround[0].photoIds })) })).status, 400);
  const saved = await post(target, { ...submission, walkaround });
  assert.equal(saved.status, 201, saved.body.error);
  assert.equal(saved.body.data.wovr_status, 'recorded');
  assert.equal(saved.body.data.ppsr.reference, 'FIXTURE-123');
  assert.equal(saved.body.data.vehicle_report, undefined);
  assert.deepEqual(records.appraisals[0].vehicle_report, report);
  assert.equal(ppsrRequests, 1);

  tradeEnvironment(t, { PPSR_URL: '', PPSR_TOKEN: '' });
  const entered = await post(path, { vin: 'JTEBR3FJX0K101854' });
  assert.equal(entered.status, 200, entered.body.error);
  assert.equal(entered.body.data.source, 'Entered VIN');
  assert.equal(entered.body.data.wovr_status, 'unavailable');
  assert.equal(entered.body.data.ppsr.status, 'error');
});
test('trade VIN lookup overlaps InfoAgent and PPSR while returning both results', async t => {
  const vin = '6T9P01V97PANA4001';
  const endpoint = 'https://ppsr.example.test/parallel';
  tradeEnvironment(t, { PPSR_URL: endpoint, PPSR_TOKEN: 'test-only' });
  const infoagent = require('../lib/infoagent');
  t.mock.method(infoagent, 'isConfigured', () => true);
  const ppsrStarted = Promise.withResolvers();
  t.mock.method(infoagent, 'lookupByVin', async query => {
    assert.equal(query.vin, vin);
    // Both checks must start independently to reach this result.
    const timeout = setTimeout(() => ppsrStarted.reject(new Error('PPSR did not start while InfoAgent was waiting')), 1500);
    try { await ppsrStarted.promise; } finally { clearTimeout(timeout); }
    return { vin, make: 'Ford', model: 'Test', year: 2021, wovr_status: 'recorded' };
  });
  const originalFetch = global.fetch;
  t.mock.method(global, 'fetch', async (url, options) => {
    if (url !== endpoint) return originalFetch(url, options);
    assert.equal(JSON.parse(options.body).vin, vin);
    ppsrStarted.resolve();
    return Response.json({ status: 'clear', reference: 'PPSR-FIXTURE' });
  });
  const { request } = await api(t);
  const result = await request('/appraisals/vehicle-lookup', { method: 'POST', body: JSON.stringify({ vin }) });
  assert.equal(result.status, 200);
  assert.equal(result.body.data.source, 'InfoAgent NEVDIS');
  assert.equal(result.body.data.wovr_status, 'recorded');
  assert.equal(result.body.data.ppsr.reference, 'PPSR-FIXTURE');
});

test('trade AI stores photo findings and returns a note summary for review', async t => {
  tradeEnvironment(t, { OPENAI_API_KEY: 'test-only', INSPECTION_AI_URL: '' });
  const originalFetch = global.fetch;
  const calls = [];
  t.mock.method(global, 'fetch', async (url, options) => {
    if (url === 'https://api.openai.com/v1/audio/transcriptions') {
      assert.equal(options.body.get('model'), 'gpt-transcribe');
      assert.equal(options.body.get('file').type, 'audio/webm');
      return Response.json({ text: 'Customer reported a scratch.' });
    }
    if (url !== 'https://api.openai.com/v1/responses') return originalFetch(url, options);
    const payload = JSON.parse(options.body);
    assert.equal(payload.store, false);
    calls.push(payload);
    const text = payload.text ? JSON.stringify({ condition: 'damage', notes: 'Scratch visible on left door.' }) : 'Customer reported a scratch.';
    return Response.json({ status: 'completed', output: [{ content: [{ type: 'output_text', text }] }] });
  });
  const storage = { readRange: async () => Buffer.from([255, 216, 255, 217]) };
  const { request, records } = await api(t, { storage });
  const lead = records.leads[0], id = new ObjectId();
  const photo = { _id: id, lead_id: String(lead._id), dealership_name: lead.dealership_name, name: 'test.jpg',
    status: 'ready', visibility: 'private', purpose: 'inspection', content_type: 'image/jpeg', storage_backend: 'mongodb', size: 4 };
  records.message_media = [photo];
  const post = (path, body) => request(`/leads/${lead._id}/appraisals/${path}`, { method: 'POST', body: JSON.stringify(body) });
  const detection = await post('damage-suggestion', { photoId: String(id) });
  assert.equal(detection.status, 200, detection.body.error);
  assert.deepEqual(photo.inspection_ai, { condition: 'damage', notes: 'Scratch visible on left door.' });
  assert.equal((await post('damage-suggestion', { photoId: String(id) })).status, 200);
  assert.equal((await post('summarise-notes', { notes: 'Customer mentioned a scratch.' })).body.data.summary, 'Customer reported a scratch.');
  assert.equal(calls.length, 2);
  const dictate = body => request(`/leads/${lead._id}/appraisals/dictation?format=webm`, { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body });
  assert.equal((await dictate(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(8)]))).body.data.transcript, 'Customer reported a scratch.');
  assert.equal((await dictate(Buffer.from('invalid audio'))).status, 400);
});

test('trade evidence gates valuation, enriches a draft, and preserves staff photo reviews', async t => {
  tradeEnvironment(t, { OPENAI_API_KEY: 'test-only' });
  const infoagent = require('../lib/infoagent');
  const report = { result: { responseCode: 'SUCCESS' }, otherProduct: { score: 0 } };
  t.mock.method(infoagent, 'isConfigured', () => true);
  t.mock.method(infoagent, 'lookupByVin', async () => ({ vin: 'WBAJB510X0BX12345',
    vehicle_report: report, vehicle_specifications: { ccRating: 2993 } }));
  const storage = { readRange: async () => Buffer.from([255, 216, 255, 217]) };
  const { app, request, records, user } = await api(t, { storage });
  const lead = records.leads[0], id = new ObjectId(), leadId = String(lead._id);
  const sections = require('../lib/trade-evidence').TRADE_VIEWS;
  const appraisal = { _id: id, lead_id: leadId, dealership: lead.dealership_name, owner_id: String(user._id),
    vin: 'WBAJB510X0BX12345', workflow_status: 'draft', revision: 0, inspection: [],
    trade_review: { vehicle: 'pending', photos: 'needs_photos' }, trade_review_due_at: new Date() };
  records.appraisals = [appraisal];
  records.message_media = sections.map((section, index) => ({ _id: new ObjectId(), lead_id: leadId, dealership_name: lead.dealership_name,
    section, name: section + '.jpg', purpose: 'inspection', visibility: 'private', status: 'ready',
    content_type: 'image/jpeg', photo_hash: String(index), inspection_ai: { condition: 'damage', notes: 'Wear visible.' } }));
  const root = `/appraisals/${id}`;
  const post = (path, body) => request(root + path, { method: 'POST', body: JSON.stringify(body) });
  assert.equal((await post('/valuation', { revision: 0, amountCents: 2000000 })).status, 409);
  for (const photo of records.message_media) {
    const response = await post('/inspection-photos', { revision: appraisal.revision, section: photo.section, photoId: String(photo._id) });
    assert.equal(response.status, 200, response.body.error);
  }
  assert.equal((await post('/valuation', { revision: appraisal.revision, amountCents: 2000000 })).status, 409);
  const assessment = await post('/photo-assessment', { revision: appraisal.revision, photoId: String(records.message_media[0]._id),
    condition: 'clear', notes: 'Marks were reflections.' });
  assert.equal(assessment.status, 200, assessment.body.error);
  await app.locals.tradeEvidence.sweep();
  assert.deepEqual(appraisal.vehicle_report, report);
  assert.equal(appraisal.trade_review.photos, 'complete');
  assert.equal(appraisal.trade_photo_findings.length, 8);
  assert.equal(appraisal.trade_photo_reviews[0].condition, 'clear');
  const valuation = await post('/valuation', { revision: appraisal.revision, amountCents: 2000000 });
  assert.equal(valuation.status, 200, valuation.body.error);
  assert.equal(valuation.body.data.vehicle_report, undefined);
  assert.equal(valuation.body.data.vehicle_specifications.ccRating, 2993);
});

test('the website form writes a customer-linked appraisal to its configured rooftop and is safe to retry', async t => {
  const secret = 'fixture-appraisal-form-key-at-least-32-characters';
  tradeEnvironment(t, { APPRAISAL_FORM_WEBHOOK_SECRET: secret, APPRAISAL_FORM_WEBHOOK_DEALERSHIP: 'South Morang Hyundai' });
  const { request, records } = await api(t);
  const body = { submissionId: 'website-0001', customer: { name: 'Test Customer', email: 'sample.customer@example.com' },
    vehicle: { make: 'Toyota', model: 'Kluger', rego: 'test01', odometer: 82500, year: 2019 }, notes: 'Small scratch' };
  const path = '/webhooks/appraisals';
  const post = (data, url = path, token = secret) => request(url, {
    method: 'POST', headers: { cookie: '', authorization: 'Bearer ' + token }, body: JSON.stringify(data),
  });
  assert.equal((await post(body, path, 'wrong')).status, 403);
  assert.equal((await post({ ...body, dealership: 'BYD South Morang' })).status, 400);
  assert.equal((await post({ ...body, customer: { name: 'Test Customer' } })).status, 400);
  assert.equal((await post(body, path + '?dryrun=true')).status, 400);
  assert.deepEqual((await post(body, path + '?dryRun=true')).body, { success: true, data: { valid: true, dryRun: true } });
  assert.equal(records.leads.length, 3);
  assert.equal(records.appraisals?.length || 0, 0);

  const saved = await post(body, path + '?dryRun=false');
  assert.equal(saved.status, 201, saved.body.error);
  const appraisal = records.appraisals[0], customer = records.leads.at(-1);
  assert.equal(appraisal.dealership, 'South Morang Hyundai');
  assert.equal(appraisal.lead_id, String(customer._id));
  assert.equal(appraisal.workflow_status, 'draft');
  assert.equal(appraisal.submitted_for_valuation_at, undefined);
  assert.equal(appraisal.rego, 'TEST01');
  assert.equal(customer.owner_name, 'Unassigned');
  assert.equal(customer.trade_in.make, 'Toyota');
  assert.equal(saved.body.data.appraisalId, String(appraisal._id));
  const repeated = await post(body);
  assert.equal(repeated.status, 200);
  assert.deepEqual(repeated.body.data, { appraisalId: saved.body.data.appraisalId, created: false });
  assert.equal(records.appraisals.length, 1);
  assert.equal((await post({ ...body, notes: 'Changed' })).status, 409);
  const list = await request('/appraisals?rooftop=South%20Morang%20Hyundai&search=website-0001');
  assert.equal(list.body.data[0]._id, saved.body.data.appraisalId);
  assert.equal((await request('/appraisals?rooftop=BYD%20South%20Morang')).body.data.length, 0);

  customer.owner_id = 'existing-owner';
  const next = await post({ ...body, submissionId: 'website-0002' });
  assert.equal(next.status, 201, next.body.error);
  assert.equal(records.leads.length, 4);
  assert.equal(records.appraisals[1].owner_id, 'existing-owner');
  assert.equal(records.appraisals[1].lead_id, String(customer._id));
  assert.equal((await post({ ...body, submissionId: 'website-0003', customer: { ...body.customer, name: 'Different Person' } })).status, 409);
  assert.equal(records.appraisals.length, 2);
});

test('partner v2 appraisals validate without writing, then persist the entire verified submission and private images once', async t => {
  const secret = 'fixture-appraisal-form-key-at-least-32-characters';
  tradeEnvironment(t, { APPRAISAL_FORM_WEBHOOK_SECRET: secret, APPRAISAL_FORM_WEBHOOK_DEALERSHIP: 'South Morang Hyundai' });
  const { request, records, user, baseUrl, token } = await api(t);
  const path = '/webhooks/appraisals', submissionId = 'completed-enquiry-1';
  const headers = { cookie: '', authorization: `Bearer ${secret}`, 'Idempotency-Key': submissionId };
  const at = '2026-01-01T00:00:00.000Z';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
  const photos = require('../lib/trade-in-opportunities').SECTIONS.map((section, index) => ({ id: `photo-${index}`, filename: `vehicle-${index}.png`, contentType: 'image/png', byteSize: png.length, createdAt: at, section }));
  const consent = kind => ({ accepted: true, timestamp: at, version: `seller-${kind}-2026-11-v1` });
  const body = { submissionId, schemaVersion: '2.0', source: 'south_morang_buyers', status: 'completed_verified', createdAt: at, completedAt: at,
    customer: { name: 'Partner test seller', phone: '+61491623501', postcode: '0800' },
    vehicle: { category: 'Trucks', condition: 'Not running', make: 'Example', model: 'Twelve', year: 2020, registration: 'TEST123',
      description: 'Rear scratch\n<check bumper>', askingPrice: 0, odometer: 0, odometerUnit: 'km', currency: 'AUD' },
    verification: { method: 'sms_link_possession', smsSentAt: at, verifiedAt: at },
    consent: { enquiry: consent('enquiry'), completion: consent('completion') }, photos,
  };
  const upload = (photo, { bytes = Buffer.concat([png.subarray(0, -1), Buffer.from([Number(photo.id.slice('photo-'.length))])]), offset = 0, dryRun = false, key = submissionId } = {}) => request(`${path}/${key}/photos/${photo.id}?byteSize=${photo.byteSize}&offset=${offset}&dryRun=${dryRun}`, {
    method: 'PUT', headers: { ...headers, 'Idempotency-Key': key, 'content-type': photo.contentType }, body: bytes,
  });
  const post = (data = body, dryRun = false, overrides = {}) => request(`${path}?dryRun=${dryRun}`, { method: 'POST', headers: { ...headers, ...overrides }, body: JSON.stringify(data) });

  for (const photo of photos) {
    const response = await upload(photo, { dryRun: true });
    assert.equal(response.status, 200, response.body.error);
    assert.equal(response.body.data.dryRun, true);
    photo.uploadId = response.body.data.uploadId;
  }
  const dry = await post(body, true);
  assert.deepEqual(dry.body, { success: true, data: { valid: true, dryRun: true } });
  assert.equal(records.partner_appraisal_photo_chunks?.length || 0, 0);
  assert.equal(records.appraisals?.length || 0, 0);
  assert.equal(records.leads.length, 3);
  for (const category of ['Cars', 'Motorcycles', 'Caravans', 'Boats', 'Trucks', 'Jet skis', 'Other']) {
    for (const condition of ['Excellent', 'Good', 'Fair', 'Not running']) {
      const vehicle = { category, condition, make: 'Example', model: 'Little twelve', year: 2019, askingPrice: 30.25 };
      const response = await post({ ...body, vehicle }, true);
      assert.equal(response.status, 200, response.body.error);
    }
  }
  assert.equal((await post(body, true, { 'Idempotency-Key': 'mismatch' })).body.errors[0].path, 'Idempotency-Key');
  assert.equal((await post({ ...body, status: 'draft' })).body.errors[0].path, 'status');
  assert.equal((await post({ ...body, photos: photos.slice(0, 7) })).body.errors[0].path, 'photos');
  assert.equal((await post({ ...body, photos: [...photos, { ...photos[0], url: 'https://example.invalid/private-token' }] })).body.errors[0].code, 'unsupported_field');
  assert.equal((await post({ ...body, consent: { ...body.consent, completion: { ...body.consent.completion, accepted: false } } })).body.errors[0].path, 'consent.completion.accepted');
  assert.equal((await post()).body.errors[0].code, 'upload_incomplete');
  assert.equal((await post({ ...body, photos: photos.slice(0, 7) }, true)).status, 400);
  assert.equal(records.leads.length, 3);
  assert.equal((await upload({ ...photos[0], byteSize: 8388609 })).body.errors[0].path, 'byteSize');
  assert.equal((await upload({ ...photos[0], contentType: 'image/svg+xml' })).status, 415);
  assert.equal((await upload({ ...photos[0], contentType: 'image/jpeg' })).status, 422);

  for (const photo of photos) {
    const response = await upload(photo);
    assert.equal(response.status, 200, response.body.error);
    assert.equal(response.body.data.uploadId, photo.uploadId);
  }
  const changed = Buffer.from(png);
  changed[changed.length - 1] ^= 1;
  assert.equal((await upload(photos[0], { bytes: changed })).status, 409);
  const other = await upload(photos[0], { key: 'other-submission' });
  assert.equal((await post({ ...body, photos: [{ ...photos[0], uploadId: other.body.data.uploadId }, ...photos.slice(1)] })).body.errors[0].code, 'upload_mismatch');
  const saved = await post();
  assert.equal(saved.status, 201, saved.body.error);
  const appraisal = records.appraisals[0], appraisalId = String(appraisal._id);
  assert.deepEqual(saved.body.data, { submissionId, appraisalId, created: true });
  assert.equal(appraisal.vehicle_type, 'truck');
  assert.equal(appraisal.odometer, 0);
  assert.deepEqual(appraisal.partner_submission, body);
  assert.equal(records.leads.at(-1).customer_postcode, '0800');
  assert.equal(records.leads.length, 4);
  assert.equal(records.partner_appraisal_photo_chunks.filter(row => row.appraisalId === appraisalId && !row.expiresAt).length, 8);
  const repeated = await post();
  assert.equal(repeated.status, 200);
  assert.deepEqual(repeated.body.data, { submissionId, appraisalId, created: false });
  assert.equal((await post({ ...body, vehicle: { ...body.vehicle, askingPrice: 950.25 } })).status, 409);
  assert.equal(records.appraisals.length, 1);
  assert.equal(records.leads.length, 4);
  assert.equal((await upload(photos[0])).status, 200);
  assert.equal(records.partner_appraisal_photo_chunks.length, 9);

  const url = `/appraisals/${appraisalId}/partner-photos/${photos[0].id}`;
  assert.equal((await request(url, { headers: { cookie: '' } })).status, 401);
  const picture = await fetch(baseUrl + url, { headers: { cookie: `booran_session=${token}` } });
  assert.equal(picture.headers.get('content-type'), 'image/png');
  assert.equal(picture.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), Buffer.concat([png.subarray(0, -1), Buffer.from([0])]));
  user.site = 'Booran Cheltenham';
  assert.equal((await request(url)).status, 404);
});
test('trade customer links protect private photos and submit once into the valuation queue', async t => {
  tradeEnvironment(t,{TRADE_IN_SEND_ENABLED:'false'});
  const {app,records,request}=await api(t);
  const lead=records.leads[0]; tradeSource(records,lead); await app.locals.tradeIns.sweep();
  const {tokenFor}=require('../lib/trade-in-opportunities');
  const opportunity=records.trade_in_opportunities[0],token=tokenFor(opportunity),path='/public/trade-ins/'+token;
  const anonymous={headers:{cookie:''}};
  const get=await request(path,anonymous); assert.equal(get.status,200); assert.equal(get.body.data.phone,undefined);
  assert.equal((await request('/public/trade-ins/'+token.slice(0,-1)+'!',anonymous)).status,404);
  const expired=tokenFor({...opportunity,expires_at:new Date(Date.now()-1000).toISOString()});
  assert.equal((await request('/public/trade-ins/'+expired,anonymous)).status,410);
  const photo={_id:new ObjectId(),trade_in_opportunity_id:opportunity._id,lead_id:String(lead._id),dealership_name:lead.dealership_name,status:'ready',visibility:'private',name:'vehicle.jpg',section:'front'};
  records.message_media=require('../lib/trade-in-opportunities').SECTIONS.map(section => ({ ...photo, _id: new ObjectId(), section }));
  const body={vehicleType:'boat',make:'Example',model:'Cruiser',photoIds:records.message_media.map(item => String(item._id))};
  const submit=body=>request(path+'/submit',{...anonymous,method:'POST',body:JSON.stringify(body)});
  assert.equal((await submit({...body,photoIds:[String(new ObjectId())]})).status,400);
  assert.equal((await submit({...body,photoIds:body.photoIds.slice(0, 7)})).status,400);
  const first=await submit(body); assert.equal(first.status,200,first.body.error);
  assert.equal((await submit(body)).body.data.appraisalId,first.body.data.appraisalId);
  assert.equal(records.appraisals.length,1); assert.equal(records.appraisals[0].workflow_status,'ready');
  assert.equal(records.appraisals[0].lead_id,String(lead._id));
  assert.equal((await submit({...body,model:'Different'})).status,409);
  assert.equal((await request(path+'/opt-out',{...anonymous,method:'POST',body:'{}'})).status,200);
  assert.equal(lead.booran_opted_out,true);
});
test('trade public photo upload retains bytes, rejects another invitation and releases incomplete slots once', async t => {
  tradeEnvironment(t,{TRADE_IN_SEND_ENABLED:'false'});
  const files=new Map();
  const storage={
    validateMedia:require('../lib/media-storage').validateMedia,
    prepare:async media=>{files.set(String(media._id),Buffer.alloc(0));return {chunk_size:2097152};},
    uploadChunk:async (media,offset,body)=>{const previous=files.get(String(media._id));assert.equal(offset,previous.length);const joined=Buffer.concat([previous,body]);files.set(String(media._id),joined);return joined.length;},
    complete:async media=>assert.equal(files.get(String(media._id)).length,media.size),
    remove:async media=>files.delete(String(media._id)),
  };
  const {app,records,request}=await api(t,{storage}),lead=records.leads[0];
  tradeSource(records,lead);await app.locals.tradeIns.sweep();
  const {tokenFor}=require('../lib/trade-in-opportunities'),op=records.trade_in_opportunities[0];
  const base='/public/trade-ins/'+tokenFor(op),anonymous={headers:{cookie:''}};
  const post=(path,body)=>request(path,{...anonymous,method:'POST',body:JSON.stringify(body)});
  assert.equal((await post(base+'/photos',{name:'clip.mp4',size:4,content_type:'video/mp4',section:'front'})).status,400);
  let response=await post(base+'/photos',{name:'car.jpg',size:4,content_type:'image/jpeg',section:'front'});
  assert.equal(response.status,201,response.body.error);
  const mediaId=response.body.data.id;
  const other={...op,_id:'f'.repeat(64)};records.trade_in_opportunities.push(other);
  const foreign='/public/trade-ins/'+tokenFor(other)+'/photos/'+mediaId+'/complete';
  assert.equal((await post(foreign,{})).status,404);
  const bytes=Buffer.from([255,216,255,217]);
  response=await request(base+'/photos/'+mediaId+'/content?offset=0',{method:'PUT',headers:{cookie:'','content-type':'application/octet-stream'},body:bytes});
  assert.equal(response.status,200,response.body.error);
  assert.equal((await post(base+'/photos/'+mediaId+'/complete',{})).status,200);
  assert.deepEqual(files.get(mediaId),bytes);assert.equal(records.message_media[0].visibility,'private');
  response=await post(base+'/photos',{name:'incomplete.jpg',size:4,content_type:'image/jpeg',section:'rear'});
  const incomplete=response.body.data.id,remove=()=>request(base+'/photos/'+incomplete,{...anonymous,method:'DELETE'});
  assert.equal((await remove()).status,200);assert.equal((await remove()).status,200);
  assert.equal(op.photo_count,1);
  assert.equal((await request(base,anonymous)).body.data.photos.length,1);
});
test('service bookings notify only three Melbourne calendar days out, remain idempotent and enforce site boundaries', async t => {
  tradeEnvironment(t,{TRADE_IN_SEND_ENABLED:'false'});
  const {app,records,request,user}=await api(t);
  const lead=records.leads[0]; tradeSource(records,lead); records.deals=[];
  const {dayKey}=require('../lib/trade-in-opportunities');
  const startsAt=dayKey(new Date(),3)+'T10:00:00+11:00';
  const body={reference:'SERVICE-ONE',dealership:lead.dealership_name,leadId:String(lead._id),startsAt,vehicle:'Tucson'};
  const post=body=>request('/trade-in/service-bookings',{method:'POST',body:JSON.stringify(body)});
  assert.equal((await post(body)).status,201); assert.equal((await post(body)).status,201);
  assert.equal(records.service_bookings.length,1);
  const booking=records.service_bookings[0];
  records.service_bookings.push({...booking,_id:'stale',observed_at:new Date(Date.now()-8*86400000).toISOString()},
    {...booking,_id:'tomorrow',starts_at:dayKey(new Date(),1)+'T10:00:00+11:00'},
    {...booking,_id:'cancelled',status:'cancelled'});
  await app.locals.tradeIns.sweep(); await app.locals.tradeIns.sweep();
  assert.equal(records.trade_in_opportunities.length,1); assert.equal(records.sales_alerts.length,1);
  const alert=(await request('/trade-in/alerts')).body.data.items[0];
  assert.match(alert.title,/3 days/);
  assert.equal((await request('/trade-in/alerts/'+alert._id+'/read',{method:'PATCH',body:'{}'})).status,200);
  assert.equal((await request('/trade-in/alerts')).body.data.total,0);
  assert.equal((await post({...body,leadId:String(records.leads[1]._id)})).status,409);
  assert.equal((await post({...body,dealership:'Booran Cheltenham'})).status,403);
  assert.equal((await post({...body,status:'cancelled',leadId:undefined})).status,201);
  await app.locals.tradeIns.sweep(); assert.equal(records.trade_in_opportunities[0].channels.sms,'cancelled');
  user.role='sales_consultant'; assert.equal((await request('/trade-in/service-bookings')).status,403);
  assert.equal(dayKey(new Date('2026-10-03T13:30:00Z'),3),'2026-10-06');
});
test('trade lost-deal calls retain manager accountability and valuation buffers stay private', async t => {
  const {request,records,user}=await api(t),lead=records.leads[0];
  lead.status='lost'; lead.owner_id=String(user._id);
  const notes={requestId:'12345678-1234-1234-1234-123456789abc',reason:'margin',notes:'Customer explained the price difference.'};
  const post=(path,body)=>request(path,{method:'POST',body:JSON.stringify(body)});
  const call='/trade-in/loss-followups/'+lead._id;
  assert.equal((await post(call,notes)).status,200); assert.equal((await post(call,notes)).status,200);
  assert.equal(lead.diary_entries.length,1);
  assert.equal((await post(call,{...notes,notes:'Changed'})).status,409);
  assert.equal((await post(call,{...notes,requestId:'22345678-1234-1234-1234-123456789abc',notes:'Second call'})).status,200);
  assert.equal((await post(call,notes)).status,200);
  assert.equal(lead.diary_entries.length,2);
  const appraisal={_id:new ObjectId(),lead_id:String(lead._id),owner_id:String(user._id),dealership:lead.dealership_name,workflow_status:'ready',revision:0};
  records.appraisals=[appraisal];
  const path='/appraisals/'+appraisal._id+'/valuation';
  let response=await post(path,{revision:0,amountCents:2000000,bufferCents:100000});
  assert.equal(response.status,200,response.body.error);
  assert.equal(response.body.data.valuation.valued_by_name,user.name);
  assert.equal(response.body.data.valuation.buffer_cents,100000);
  assert.equal((await post(path,{revision:0,amountCents:1})).status,409);
  user.role='sales_consultant';
  response=await request('/appraisals/'+appraisal._id);
  assert.equal(response.body.data.valuation.amount_cents,1900000);
  assert.equal(response.body.data.valuation.gross_amount_cents,undefined);
  assert.equal(response.body.data.valuation.buffer_cents,undefined);
  assert.equal((await post(path,{revision:1,amountCents:1})).status,403);
  assert.equal((await post(call,{...notes,requestId:'22345678-1234-1234-1234-123456789abc'})).status,403);
});

test('out-of-window next actions save once, leave Today, and resolve through scoped manager approval', async t => {
  const {request,records,user}=await api(t),lead=records.leads[0];Object.assign(lead,{owner_id:String(user._id),owner_name:user.name,created_at:new Date().toISOString()});
  const post=(path,body)=>request(path,{method:'POST',body:JSON.stringify(body)}), path=`/leads/${lead._id}`;
  const payload={title:'Call in December',note:'Customer requested a later call',dueAt:new Date(Date.now()+12*86400000).toISOString(),requestId:'12345678-1234-1234-1234-123456789abc'};
  user.role='sales_consultant';let response=await post(path+'/next-action',payload);assert.equal(response.status,200,response.body.error);
  assert.equal(response.body.data.next_action_review.status,'pending');assert.equal(records.sales_tasks.length,1);assert.equal(records.sales_tasks[0].status,'awaiting_approval');
  assert.equal((await post(path+'/next-action',payload)).status,200);assert.equal(records.sales_tasks.length,1);
  assert.equal((await post(path+'/next-action',{...payload,note:'Different'})).status,409);
  const reviewId=response.body.data.next_action_review.id;
  assert.equal((await post(path+'/followup-review',{reviewId,action:'approve'})).status,403);
  assert.equal((await request('/sales-tasks?status=open')).body.data.length,0);
  const daily=(await request('/daily-oversight?queuePage=1')).body.data;assert.equal(daily.members[0].todoLeads.length,0);
  user.role='manager';const queue=(await request('/manager-approvals')).body.data;assert.equal(queue.requests[0].kind,'followup');
  response=await post(path+'/followup-review',{reviewId,action:'approve'});assert.equal(response.status,200,response.body.error);assert.equal(records.sales_tasks[0].status,'open');
  assert.equal(response.body.data.next_action.due_at,payload.dueAt);assert.equal(response.body.data.next_action.status,'open');
  assert.equal((await post(path+'/followup-review',{reviewId,action:'approve'})).status,409);
  response=await post(path+'/next-action',{...payload,requestId:'22345678-1234-1234-1234-123456789abc'});
  assert.equal((await post(path+'/followup-review',{reviewId:response.body.data.next_action_review.id,action:'reject',notes:'Call this week instead'})).status,200);
  assert.ok(records.sales_tasks.some(task=>task.kind==='followup_rejected'&&task.status==='open'));
  const cancelled=records.sales_tasks.find(task=>task.status==='cancelled');
  assert.equal((await request(`/sales-tasks/${cancelled._id}`,{method:'PATCH',body:JSON.stringify({status:'open'})})).status,409,'a rejected date cannot bypass review by reopening its task');
});

test('consent is audited, blocks SMS, and salesperson contact restoration requires manager approval', async t => {
  let sends=0;const {request,records,user}=await api(t,{sms:{configured:()=>true,normalisePhone:require('../lib/phone').normalisePhone,sendSms:async()=>{sends++;return{status:'queued'};}}});
  const lead=records.leads[0];Object.assign(lead,{owner_id:String(user._id),customer_phone:'0412345678'});
  const post=(path,body)=>request(`/leads/${lead._id}/`+path,{method:'POST',body:JSON.stringify(body)});
  assert.equal((await post('consent',{optOut:true,reason:'Customer requested no contact'})).body.data.opted_out,true);
  assert.equal((await post('messages',{body:'Fixture message',media_ids:[],request_id:'12345678-1234-1234-1234-123456789abc'})).status,403);assert.equal(sends,0);
  user.role='sales_consultant';let response=await post('consent',{optOut:false,reason:'Customer asked to resume contact'});assert.equal(response.body.data.opted_out,true);assert.equal(response.body.data.consent_review.status,'pending');
  assert.equal((await post('consent-review',{reviewId:lead.consent_review.id,action:'approve',notes:'Consent confirmed'})).status,403);
  user.role='manager';response=await post('consent-review',{reviewId:lead.consent_review.id,action:'approve',notes:'Consent confirmed directly'});assert.equal(response.body.data.opted_out,false);
  assert.ok(lead.diary_entries.every(entry=>entry.kind==='consent'&&entry.author_role));
});

test('manager notes retain role badges and retries do not duplicate diary entries', async t => {
  const {request,records,user}=await api(t),lead=records.leads[0],path=`/leads/${lead._id}/notes`, body={note:'Manager checked this prospect',requestId:'12345678-1234-1234-1234-123456789abc'};
  const post=value=>request(path,{method:'POST',body:JSON.stringify(value)});
  assert.equal((await post(body)).status,200);assert.equal((await post(body)).status,200);assert.equal(lead.diary_entries.length,1);assert.equal(lead.diary_entries[0].author_role,user.role);
  assert.equal((await post({...body,note:'Changed note'})).status,409);
  user.role='sales_consultant';lead.owner_id=String(user._id);assert.equal((await post({...body,requestId:'22345678-1234-1234-1234-123456789abc'})).status,200);assert.equal(lead.diary_entries[1].author_role,'sales_consultant');
});

test('the salesperson Today task filter includes overdue work but excludes tomorrow, completed and pending items',async t=>{
  const {request,records,user}=await api(t),lead=records.leads[0],now=Date.now();
  records.sales_tasks=[{title:'Overdue',status:'open',due_at:new Date(now-2*86400000).toISOString()},
    {title:'Tomorrow',status:'open',due_at:new Date(now+2*86400000).toISOString()},
    {title:'Pending',status:'awaiting_approval',due_at:new Date(now-86400000).toISOString()},
    {title:'Completed',status:'completed',due_at:new Date(now-86400000).toISOString()}].map(row=>({...row,_id:new ObjectId(),assignee_id:String(user._id),dealership:lead.dealership_name,lead_id:String(lead._id)}));
  const result=await request('/sales-tasks?status=open&assignee=me&due=today');assert.deepEqual(result.body.data.map(row=>row.title),['Overdue']);
  assert.equal((await request('/sales-tasks?status=open')).body.data.length,2,'future tasks remain in the full diary');
});

test('completed video events close matching video actions once without completing calls, pending reviews or newer work',async()=>{
  const {completeVideoActions}=require('../lib/crm-updates'),lead={_id:new ObjectId(),dealership_name:'South Morang Hyundai',next_action:{title:'Send customer video',recorded_at:'2026-11-16T00:00:00Z',due_at:'2026-11-17T00:00:00Z',status:'open'}},records={leads:[lead]},db=fixtureDb(records);
  records.sales_tasks=[{title:'Record customer video',status:'open'},{title:'Send customer video',status:'open'},{title:'Call customer',status:'open'},
    {title:'Send another video',status:'open',createdAt:'2026-11-18T00:00:00Z'},{title:'Send pending video',status:'awaiting_approval'}].map(row=>({_id:new ObjectId(),lead_id:String(lead._id),dealership:lead.dealership_name,createdAt:'2026-11-16T00:00:00Z',...row}));
  await completeVideoActions(db,String(lead._id),'uploaded','staff','2026-11-17T00:00:00Z');assert.equal(records.sales_tasks[0].status,'completed');assert.equal(records.sales_tasks[1].status,'open');
  await completeVideoActions(db,String(lead._id),'sent','staff','2026-11-17T01:00:00Z');assert.equal(records.sales_tasks[1].status,'completed');assert.equal(lead.next_action.status,'completed');
  for(const index of [2,3])assert.equal(records.sales_tasks[index].status,'open');assert.equal(records.sales_tasks[4].status,'awaiting_approval');
  await completeVideoActions(db,String(lead._id),'sent','staff','2026-11-17T01:00:00Z');assert.equal(records.sales_tasks[1].completion_events.length,1);
});

test('pasted same-customer video links count as sent activity and complete video tasks while foreign links do not',async t=>{
  const {request,records}=await api(t,{sms:{configured:()=>true,normalisePhone:require('../lib/phone').normalisePhone,sendSms:async()=>({status:'delivered'})}}),lead=records.leads[0];lead.customer_phone='0412345678';
  const media={_id:new ObjectId(),lead_id:String(lead._id),dealership_name:lead.dealership_name,share_token:'c'.repeat(64),status:'ready',content_type:'video/mp4'};records.message_media=[media];
  records.sales_tasks=[{_id:new ObjectId(),lead_id:String(lead._id),dealership:lead.dealership_name,title:'Send customer video',status:'open',createdAt:new Date(Date.now()-60000).toISOString()}];
  const post=(body,id)=>request(`/leads/${lead._id}/messages`,{method:'POST',body:JSON.stringify({body,media_ids:[],request_id:id})});
  assert.equal((await post('https://foreign.example/api/media/'+media.share_token,'12345678-1234-1234-1234-123456789abc')).status,201);assert.equal(records.sales_tasks[0].status,'open');
  assert.equal((await post(require('../lib/customer-messages').shareUrl(media),'22345678-1234-1234-1234-123456789abc')).status,201);assert.equal(records.sales_tasks[0].status,'completed');assert.equal(lead.diary_entries.at(-1).kind,'video_sent');
});

test('bulk reassignment preserves future diary dates, transfers pending tasks, and refuses stale or out-of-scope rows', async t => {
  const {request,records,user}=await api(t),lead=records.leads[0],paul={_id:new ObjectId(),name:'Paul fixture',active:true,role:'sales_consultant',site:lead.dealership_name};records.users.push(paul);
  Object.assign(lead,{owner_id:String(user._id),next_action:{title:'Later call',due_at:'2026-12-02T00:00:00Z'}});
  records.sales_tasks=[{_id:new ObjectId(),lead_id:String(lead._id),dealership:lead.dealership_name,assignee_id:String(user._id),status:'awaiting_approval',due_at:lead.next_action.due_at}];
  const post=body=>request('/leads/bulk-assignment',{method:'POST',body:JSON.stringify(body)}),body={leads:[{id:String(lead._id),expectedOwnerId:String(user._id)},{id:String(records.leads[2]._id),expectedOwnerId:null}],assigneeId:String(paul._id)};
  let result=await post(body);assert.equal(result.status,200,result.body.error);assert.equal(result.body.data.reassigned.length,1);assert.equal(result.body.data.errors.length,1);
  assert.equal(lead.next_action.due_at,'2026-12-02T00:00:00Z');assert.equal(records.sales_tasks[0].assignee_id,String(paul._id));
  result=await post(body);assert.equal(result.body.data.reassigned.length,0);assert.equal(result.body.data.errors[0].error,'Assignment changed. Refresh and review.');
});

test('allocation alerts are private, readable once, and refreshed by genuine reassignments', async t => {
  const { request, records, user } = await api(t);
  const lead = records.leads[0], id = String(lead._id), rooftop = encodeURIComponent(lead.dealership_name);
  const reps = ['First', 'Second'].map(name => ({ _id: new ObjectId(), name, email: `${name.toLowerCase()}@example.test`, site: lead.dealership_name, role: 'sales_consultant', active: true }));
  records.users.push(...reps);
  const [first, second] = reps.map(rep => String(rep._id));
  const signInAs = person => { records.sessions[0].userId = person._id; };
  const assign = (expectedOwnerId, assigneeId) => request(`/leads/${id}/assignment`, { method: 'PATCH', body: JSON.stringify({ expectedOwnerId, assigneeId }) });
  const feed = async (site = rooftop) => {
    const response = await request(`/lead-alerts?kind=lead_assignment&unread=true&rooftop=${site}`);
    assert.equal(response.status, 200, response.body.error);
    return response.body;
  };
  const mark = alert => request(`/lead-alerts/${alert._id}/read?rooftop=${rooftop}`, { method: 'PATCH', body: '{}' });
  const markAll = () => request(`/notifications/read-all?rooftop=${rooftop}`, { method: 'POST', body: '{"includeAlerts":true}' });

  assert.equal((await assign(null, first)).status, 200);
  assert.equal((await assign(null, first)).status, 409);
  assert.equal((await assign(first, first)).status, 200);
  assert.equal(records.sales_alerts.length, 1, 'saving the same owner or retrying creates no extra alert');
  const initial = records.sales_alerts[0];
  assert.equal((await feed()).pagination.total, 0, 'an allocating manager cannot read another recipient’s alerts');
  assert.ok(!(await request('/lead-alerts')).body.data.some(alert => alert._id === initial._id));
  assert.equal((await mark(initial)).status, 404);
  assert.equal((await markAll()).status, 200);

  signInAs(reps[0]);
  const firstFeed = await feed();
  assert.equal(firstFeed.pagination.total, 1);
  assert.equal(firstFeed.data[0].customer, 'Alice');
  assert.equal(firstFeed.data[0].assigned_by_name, user.name);
  assert.equal(firstFeed.data[0].title, 'New lead assigned');
  assert.equal((await feed('South%20Morang%20Kia')).pagination.total, 0);
  assert.equal((await mark(initial)).status, 200);
  assert.equal((await mark(initial)).status, 200, 'acknowledging twice is safe');
  assert.equal((await feed()).pagination.total, 0);

  signInAs(user);
  lead.status = 'following_up';
  const bulk = await request('/leads/bulk-assignment', { method: 'POST', body: JSON.stringify({ leads: [{ id, expectedOwnerId: first }], assigneeId: second }) });
  assert.deepEqual(bulk.body.data.reassigned, [id]);
  signInAs(reps[0]);
  assert.equal((await feed()).pagination.total, 0);
  assert.equal((await mark(initial)).status, 404);
  signInAs(reps[1]);
  const secondFeed = await feed();
  assert.equal(secondFeed.pagination.total, 1);
  assert.equal(secondFeed.data[0].title, 'Opportunity assigned');
  assert.equal((await markAll()).status, 200);
  assert.equal((await feed()).pagination.total, 0);

  signInAs(user);
  lead.loss_review = { id: 'review-id', status: 'pending' };
  const review = await request(`/leads/${id}/loss-review`, { method: 'POST', body: JSON.stringify({ action: 'reassign', reviewId: 'review-id', assigneeId: first, notes: 'Follow up' }) });
  assert.equal(review.status, 200, review.body.error);
  signInAs(reps[0]);
  assert.equal((await feed()).pagination.total, 1, 'the same salesperson gets a fresh alert when the opportunity is allocated back');
  signInAs(user);
  assert.equal((await assign(first, null)).status, 200);
  signInAs(reps[0]);
  assert.equal((await feed()).pagination.total, 0, 'unassigning clears the previous recipient’s unread alert');
});

test('Nextgate records the first Sales Floor receipt without replacing original enquiry time or backfilling older leads', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-05T00:00:00Z') });
  const { request, records } = await api(t);
  const { importCustomers } = require('../lib/nexgate-sync');
  const seller = require('../lib/nexgate-client').DEALERSHIPS.find(([name]) => name === 'South Morang Hyundai')[1];
  const database = fixtureDb(records);
  const sourceDate = '2026-01-01T11:02:18.267Z';
  const customer = { id: 'arrival-audit', firstName: 'Synthetic', lastName: 'Buyer', mobilePhone: '0491570086',
    lead: { id: 'first-arrival', leadCreatedDate: sourceDate, leadSource: 'carsales', stage: 'new' } };
  const before = Date.now();
  assert.equal((await importCustomers(database, seller, [customer])).inserted, 1);
  const row = records.leads.at(-1);
  const firstReceipt = row.sales_floor_received_at.toISOString();
  assert.ok(Date.parse(firstReceipt) >= before);
  assert.equal(row.created_at, sourceDate);
  const read = () => request(`/leads/${row._id}`);
  const loaded = await read();
  assert.equal(loaded.body.data.sales_floor_received_at, firstReceipt);
  assert.equal(loaded.body.data.created_at, sourceDate);
  const listed = await request('/leads?dealership=South%20Morang%20Hyundai');
  assert.equal(listed.body.data[0].sales_floor_received_at, firstReceipt);

  customer.lead.stage = 'contacted';
  assert.equal((await importCustomers(database, seller, [customer])).inserted, 0);
  assert.equal(row.nexgate.stage, 'contacted');
  assert.equal((await read()).body.data.sales_floor_received_at, firstReceipt);

  delete row.sales_floor_received_at;
  await importCustomers(database, seller, [customer]);
  assert.equal((await read()).body.data.sales_floor_received_at, undefined);
});

test('DealerSocket imports still attach once to matching Nextgate leads and send conflicts to manager review', async () => {
  const {createUniqueLead,refreshSourceAlias}=require('../lib/lead-identity'),records={},db=fixtureDb(records),primary={_id:new ObjectId(),dealership_name:'South Morang Hyundai',source:'Nexgate',customer_name:'Alex Example',customer_phone:'0412345678',customer_email:'alex@example.test',status:'following_up',owner_id:'salesperson',created_at:'2026-01-01T00:00:00Z'};
  records.leads=[primary];const incoming={...primary,_id:new ObjectId(),source:'DealerSocket',deal_id:'socket-fixture',customer_phone:'+61412345678',notes:'Source details'};
  let result=await createUniqueLead(db,incoming,{name:'Fixture importer'},true);assert.equal(result.attached,true);assert.equal(records.leads.length,1);assert.equal(result.lead.owner_id,'salesperson');assert.equal(result.lead.source_refs[0].source,'DealerSocket');
  const linkedReceipt = result.lead.source_refs[0].sales_floor_received_at;
  assert.ok(linkedReceipt instanceof Date);
  await refreshSourceAlias(db, String(primary._id), { ...incoming, sms_campaign: { stage: 'contacted' } });
  assert.equal(records.leads[0].source_refs[0].sales_floor_received_at, linkedReceipt);
  assert.equal(records.leads[0].sales_floor_received_at, undefined);
  const diaryCount=result.lead.diary_entries.length;result=await createUniqueLead(db,incoming,{name:'Fixture importer'},true);assert.equal(result.lead.diary_entries.length,diaryCount);
  await assert.rejects(createUniqueLead(db,{...incoming,dealership_name:'South Morang Kia'},{name:'Fixture importer'},true),{status:409},'a source alias cannot disclose or move another dealership customer');
  result=await createUniqueLead(db,{...incoming,_id:new ObjectId(),customer_name:'Another Person'},{name:'Fixture importer'},true);assert.equal(result.duplicate,true);assert.equal(records.leads.length,1);
  const emailOnly={...incoming,_id:new ObjectId(),customer_phone:''};result=await createUniqueLead(db,emailOnly,{name:'Fixture importer'},true);assert.equal(result.attached,true);
  records.leads.push({...primary,_id:new ObjectId(),dealership_name:'South Morang Kia'});assert.equal(records.leads.length,2);
});

test('video views update customer history and notify once, while generic approved clips can be attached without uploading', async t => {
  const {request,records,user}=await api(t),lead=records.leads[0],media={_id:new ObjectId(),lead_id:String(lead._id),dealership_name:lead.dealership_name,status:'ready',content_type:'video/mp4',name:'Generic welcome',size:10,share_token:'b'.repeat(64),storage_key:'files/123456781234567812345678'};
  records.message_media=[media];const post=(path,body)=>request(path,{method:'POST',body:JSON.stringify(body)});
  const event={event:'view',session:'12345678-1234-1234-1234-123456789abc'};
  assert.equal((await post(`/media/${media.share_token}/events`,event)).status,200);assert.equal((await post(`/media/${media.share_token}/events`,event)).status,200);
  assert.equal(media.views,1);assert.ok(lead.last_video_viewed_at);assert.equal(records.sales_alerts.filter(row=>row.kind==='video_viewed').length,1);
  assert.equal(lead.diary_entries.filter(entry=>entry.kind==='video_viewed').length,1);
  const publish=`/leads/${lead._id}/media/${media._id}/publish-template`;
  assert.equal((await post(publish,{title:'Welcome clip'})).status,400);
  assert.equal((await post(publish,{title:'Welcome clip',confirmNoCustomerDetails:true})).status,200);
  const library=(await request('/video-library')).body.data;assert.equal(library.length,1);
  const result=await post(`/leads/${lead._id}/video-library/${encodeURIComponent(library[0].id)}/attach`,{});assert.equal(result.status,201,result.body.error);assert.notEqual(result.body.data.url,require('../lib/customer-messages').shareUrl(media));
  const copied=records.message_media.find(row=>String(row._id)===result.body.data.id);assert.equal(copied.storage_key,media.storage_key);assert.equal(copied.views,0);
  user.role='sales_consultant';lead.owner_id=String(user._id);assert.equal((await post(publish,{title:'Not approved',confirmNoCustomerDetails:true})).status,403);
});

test('Connex releases hidden details through the configured manager while preserving platform salesperson ownership', async () => {
  const {ConnexService}=require('../lib/connex-service'),{ingestSnapshot}=require('../lib/connex-store');
  const mark={_id:new ObjectId(),name:'Mark Robinson',active:true,role:'sales_manager',site:'South Morang Hyundai'},records={users:[mark]},db=fixtureDb(records),calls=[];
  const source=connexFixture(),service=new ConnexService(async()=>db,{configured:true,settings:{writes:true},apply:async action=>{calls.push(action);return {...source,phone:'0412345678',salesperson:mark.name,stage:'Accepted'};}});
  const before=await ingestSnapshot(db,source);records.leads[0].owner_id='salesperson';records.leads[0].owner_name='Paul fixture';
  const revealed=await service.revealContacts(db,source);assert.equal(calls[0].salesperson,mark.name);assert.equal(calls[0].action,'accept');
  await ingestSnapshot(db,revealed.snapshot,{preserveOwner:revealed.preserveOwner});assert.equal(records.leads[0].owner_id,'salesperson');assert.equal(records.leads[0].customer_phone,'+61412345678');
  await ingestSnapshot(db,revealed.snapshot);assert.equal(records.leads[0].owner_id,'salesperson');assert.equal(before.leadId,String(records.leads[0]._id));
  service.client.settings.writes=false;assert.equal((await service.revealContacts(db,source)).preserveOwner,false);assert.equal(calls.length,1);
});

test('pulling a masked Connex lead allocates to Mark in Connex, unmasks contact details, and assigns Mark in Sales Floor', async () => {
  const { ConnexService } = require('../lib/connex-service'), { ingestSnapshot } = require('../lib/connex-store');
  const mark = { _id: new ObjectId(), name: 'Mark Robinson', active: true, role: 'sales_manager', site: 'South Morang Hyundai' };
  const records = { users: [mark] }, db = fixtureDb(records), calls = [];
  const source = connexFixture({ phone: '', email: '', salesperson: '' });
  const service = new ConnexService(async () => db, {
    configured: true,
    settings: { writes: true },
    apply: async action => {
      calls.push(action);
      return { ...source, name: 'John Doe', phone: '0412345678', email: 'john@example.com', salesperson: 'Mark', stage: 'Accepted' };
    }
  });
  await ingestSnapshot(db, source);
  assert.equal(records.leads[0].owner_id, null);
  assert.equal(records.leads[0].owner_name, 'Unassigned');
  assert.equal(records.leads[0].customer_phone, '');

  const revealed = await service.revealContacts(db, source);
  assert.equal(calls[0].salesperson, mark.name);
  assert.equal(calls[0].action, 'accept');

  await ingestSnapshot(db, revealed.snapshot, { preserveOwner: revealed.preserveOwner });
  assert.equal(records.leads[0].owner_id, String(mark._id));
  assert.equal(records.leads[0].owner_name, 'Mark Robinson');
  assert.equal(records.leads[0].customer_name, 'John Doe');
  assert.equal(records.leads[0].customer_phone, '+61412345678');
  assert.equal(records.leads[0].customer_email, 'john@example.com');
  assert.equal(records.integration_sync.find(r => r.recordId === source.recordId).detailsPending, false);
});

test('lead status returns only scoped feed checkpoints without enquiry history or internal state', async t => {
  const {request,records,user}=await api(t);user.site='South Morang Hyundai';
  records.integration_sync=[{_id:'feed',kind:'dealersocket',dealership:user.site,sourceRecords:123,lease_token:'private-control',snapshot:{name:'Private customer'}},
    {_id:'email',kind:'inbound_email',dealership:user.site,address:'fixture@example.test',last_uid:42},
    {_id:'other',kind:'dealersocket',dealership:'South Morang Kia',sourceRecords:456},
    ...Array.from({length:2000},(_,i)=>({_id:`record-${i}`,kind:'connex_record',dealership:user.site,snapshot:{name:'Private customer'}}))];
  const result=await request('/integrations/lead-status?rooftop=South%20Morang%20Hyundai');
  assert.equal(result.status,200);assert.equal(result.body.data.states.length,2);
  assert.equal(result.body.data.states[0].sourceRecords,123);
  for(const value of ['Private customer','private-control','last_uid','South Morang Kia'])assert.ok(!JSON.stringify(result.body).includes(value),value);
  assert.ok(JSON.stringify(result.body).length<2000);
});

test('Connex common views paginate without losing global facets or filtering across pages', async t => {
  const {request,records,user}=await api(t);user.site='South Morang Hyundai';
  records.integration_sync=Array.from({length:45},(_,i)=>({_id:`page-${i}`,kind:'connex_record',dealership:user.site,recordId:`fixture-${String(i).padStart(2,'0')}`,
    snapshot:connexFixture({recordId:`fixture-${i}`,createdAt:new Date(Date.UTC(2026,0,i+1)).toISOString(),stage:i<25?'Distributed':'Closed Won',type:i===0?'Finance':'Website',salesperson:i===0?'Paul Daoud':''})}));
  let result=await request('/connex/records?page=2');assert.equal(result.body.pagination.total,45);assert.equal(result.body.data.length,20);
  assert.equal(result.body.data[0].recordId,'fixture-24');assert.deepEqual(result.body.facets.types,['Finance','Website']);
  result=await request('/connex/records?view=open&page=2');assert.equal(result.body.pagination.total,25);assert.equal(result.body.data.length,5);
  assert.ok(result.body.data.every(row=>row.snapshot.stage==='Distributed'));
  result=await request('/connex/records?view=open&stage=Closed%20Won');assert.equal(result.body.pagination.total,0);
  result=await request('/connex/records?salesperson=Unassigned');assert.equal(result.body.pagination.total,44);
  result=await request('/connex/records?type=Finance');assert.equal(result.body.pagination.total,1);assert.equal(result.body.data[0].snapshot.salesperson,'Paul Daoud');
});

test('managers remain eligible for self-assignment while allocating work directly to salespeople', async t => {
  const { request, records, user } = await api(t); Object.assign(user, { name: 'Quoc Truong', site: 'South Morang Hyundai', role: 'sales_manager', allocation_only: true });
  const paul = { _id: new ObjectId(), name: 'Paul Daoud', role: 'sales_consultant', site: user.site, active: true }; records.users.push(paul);
  const created = await request('/leads', { method: 'POST', body: JSON.stringify({ name: 'Routing fixture', dealership: user.site, owner_name: user.name.toUpperCase() }) });
  assert.equal(created.status, 201, created.body.error); assert.equal(created.body.data.owner_name, user.name.toUpperCase());
  const path = `/leads/${created.body.data.id}`;
  assert.equal((await request(path, { method: 'PATCH', body: JSON.stringify({ assignedTo: user.name }) })).status, 200);
  const assignees = (await request(path + '/assignees')).body.data;
  assert.ok(assignees.some(person => person.id === String(paul._id))); assert.ok(assignees.some(person => person.id === String(user._id)));
  assert.equal((await request(path + '/assignment', { method: 'PATCH', body: JSON.stringify({ assigneeId: String(user._id), expectedOwnerId: null }) })).status, 200);
  const changed = await request(path + '/assignment', { method: 'PATCH', body: JSON.stringify({ assigneeId: String(paul._id), expectedOwnerId: String(user._id) }) });
  assert.equal(changed.status, 200, changed.body.error); assert.equal(changed.body.data.owner_id, String(paul._id));
  const entry = records.leads.find(lead => String(lead._id) === created.body.data.id).diary_entries.at(-1);
  assert.equal(entry.kind, 'assignment'); assert.equal(entry.assignee_id, String(paul._id));
  const day = (await request('/daily-oversight?rooftop=South%20Morang%20Hyundai&queuePage=1')).body.data.workday;
  assert.ok(day.members.some(person => person.name === 'Quoc Truong'));
  const row = day.members.find(person => person.name === 'Paul Daoud'); assert.equal(row.targets.videosSent, 1); assert.equal(row.signals.videosSent, 'red');
});

test('allocation-only repair queues only active imported defaults, preserves real allocations and final outcomes, and is repeatable', async () => {
  const { planAllocationOnlyRouting, applyAllocationOnlyRouting } = require('../lib/allocation-only');
  const manager = { _id: new ObjectId(), name: 'Allocator fixture', role: 'sales_manager', site: 'South Morang Hyundai', active: true };
  const base = { owner_id: String(manager._id), owner_name: manager.name, owner_source: 'connex', dealership_name: manager.site, status: 'following_up' };
  const leads = [ {}, { status: 'sold' }, { status: 'lost' }, { assigned_by: 'real-manager' },
    { loss_review: { status: 'pending' } }, { booran_edited_fields: ['owner_name'] }, { dealership_name: 'South Morang Kia' } ].map(extra => ({ ...base, ...extra, _id: new ObjectId() }));
  const records = { users: [manager], leads, sales_tasks: [{ _id: new ObjectId(), lead_id: String(leads[0]._id), dealership: manager.site,
    assignee_id: String(manager._id), assignee_name: manager.name, status: 'open' }] }, db = fixtureDb(records);
  const plan = await planAllocationOnlyRouting(db, manager.name, manager.site); assert.equal(plan.leads.length, 1);
  const result = await applyAllocationOnlyRouting(db, plan); assert.equal(result.returnedToQueue, 1);
  assert.equal(manager.allocation_only, true); assert.equal(leads[0].owner_id, null); assert.equal(records.sales_tasks[0].assignee_id, null);
  for (const lead of leads.slice(1)) assert.equal(lead.owner_id, String(manager._id));
  assert.equal((await applyAllocationOnlyRouting(db, plan)).returnedToQueue, 0);
  const replay = await planAllocationOnlyRouting(db, manager.name, manager.site); assert.equal(replay.leads.length, 0);
  const concurrent = { ...base, _id: new ObjectId() }; records.leads.push(concurrent);
  const nextPlan = await planAllocationOnlyRouting(db, manager.name, manager.site);
  Object.assign(concurrent, { owner_id: 'paul-fixture', owner_name: 'Paul fixture', assigned_by: 'another-manager', process_revision: 1 });
  const guarded = await applyAllocationOnlyRouting(db, nextPlan);
  assert.equal(guarded.returnedToQueue, 0); assert.equal(guarded.skippedConcurrentChanges, 1);
  assert.equal(concurrent.owner_id, 'paul-fixture');
});

test('Connex source mapping permits manager self-assignment despite a legacy flag', async () => {
  const { ingestSnapshot } = require('../lib/connex-store');
  const manager = { _id: new ObjectId(), name: 'Allocator fixture', role: 'sales_manager', site: 'South Morang Hyundai', active: true, allocation_only: true };
  const records = { users: [manager] }, db = fixtureDb(records);
  await ingestSnapshot(db, connexFixture({ salesperson: manager.name }));
  assert.equal(records.leads[0].owner_id, String(manager._id)); assert.equal(records.leads[0].owner_name, manager.name);
});
test('Connex saved filters and defaults are private to the manager; filters and source export imports remain scoped', async t => {
  const { request, records, user, app } = await api(t); user.site = 'South Morang Hyundai';
  app.locals.connex.client = { configured: true, settings: { writes: true } };
  const { ingestSnapshot } = require('../lib/connex-store');
  await ingestSnapshot(fixtureDb(records), connexFixture({ phone: '0412345678', type: 'Finance', salesperson: 'Quoc Truong' }));
  let result = await request('/connex/records?search=0412345678&type=Finance&stage=Distributed'); assert.equal(result.body.pagination.total, 1);
  assert.deepEqual(result.body.facets.types, ['Finance']);
  assert.equal((await request('/connex/records?stage=Closed%20Won')).body.pagination.total, 0);
  const save = await request('/connex/views', { method: 'PUT', body: JSON.stringify({ action: 'save', name: 'Finance pending', filters: { type: 'Finance', view: 'not_accepted' } }) });
  const id = save.body.data.views[0].id;
  assert.equal((await request('/connex/views', { method: 'PUT', body: JSON.stringify({ action: 'pin', id }) })).body.data.pinnedId, id);
  const first = user._id; user._id = new ObjectId(); records.sessions[0].userId = user._id;
  assert.equal((await request('/connex/views')).body.data.views.length, 0);
  assert.equal((await request('/connex/views', { method: 'PUT', body: JSON.stringify({ action: 'pin', id }) })).status, 404);
  user._id = first; records.sessions[0].userId = first;
  result = await request('/connex/import-references', { method: 'POST', body: JSON.stringify({ text: 'OpportunityId\n006TJ000013YBI9\n006TJ000013YBI9YAO' }) });
  assert.equal(result.body.data.queued, 1); assert.equal(records.leads.length, 4);
  assert.equal((await request('/connex/records?from=2026-02-31')).status, 400);
});
test('bulk Connex updates keep per-record approval gates and stable request identities', async t => {
  const { request, records, user, app } = await api(t); user.site = 'South Morang Hyundai';
  app.locals.connex.client = { configured: true, settings: { writes: true } };
  const { ingestSnapshot } = require('../lib/connex-store');
  const imported = await ingestSnapshot(fixtureDb(records), connexFixture());
  const input = { recordIds: [connexFixture().recordId], action: 'accept', requestId: 'bulk-fixture-123' };
  const post = body => request('/connex/bulk-actions', { method: 'POST', body: JSON.stringify(body) });
  assert.equal((await post(input)).body.data.jobs.length, 1); assert.equal((await post(input)).body.data.jobs.length, 1);
  assert.equal(records.integration_sync.filter(row => row.kind === 'connex_job').length, 1);
  let result = await post({ ...input, action: 'close_lost', requestId: 'loss-fixture-bulk' }); assert.equal(result.body.data.errors.length, 1);
  const lead = records.leads.find(row => String(row._id) === imported.leadId);
  lead.status = 'lost'; lead.loss_review = { status: 'approved', reason: 'Fixture price reason', connex_lost_reason: 'Lost on Price' };
  result = await post({ ...input, action: 'close_lost', requestId: 'loss-fixture-approved' }); assert.equal(result.body.data.jobs.length, 1);
  assert.equal(records.integration_sync.find(row => row.payload?.action === 'close_lost').payload.lostReason, 'Lost on Price');
  assert.equal((await post({ ...input, recordIds: Array(51).fill(input.recordIds[0]) })).status, 400);
  user.role = 'sales_consultant'; assert.equal((await post(input)).status, 403);
});
test('temporary Connex discovery failures do not stop queued details or discard backfill on a manual retry', async () => {
  const { ConnexService } = require('../lib/connex-service'); const records = {}, db = fixtureDb(records), id = connexFixture().recordId;
  records.integration_sync = [{ _id: `connex:candidate:${id}`, kind: 'connex_candidate', dealership: 'South Morang Hyundai', recordId: id, last_read_at: new Date(0) }];
  const service = new ConnexService(async () => db, { configured: true, settings: { writes: true }, close: async () => {}, list: async () => { throw Object.assign(new Error('fixture timeout'), { name: 'TimeoutError' }); }, read: async () => connexFixture() });
  await service.run(); const control = records.integration_sync.find(row => row._id === 'connex:control');
  assert.equal(records.leads.length, 1); assert.equal(control.error, null); assert.ok(control.discovery_error.includes('retry automatically'));
  const read = records.integration_sync.find(row => row.kind === 'connex_candidate').last_read_at;
  await service.requestSync(); assert.equal(+records.integration_sync.find(row => row.kind === 'connex_candidate').last_read_at, +read);
});
test('temporary worker errors retry promptly and expose their phase instead of applying the authentication delay', async () => {
  const { ConnexService } = require('../lib/connex-service'); const records = {}, db = fixtureDb(records);
  const service = new ConnexService(async () => db, { configured: true, settings: { writes: true }, close: async () => {} });
  service.milestones = async () => { throw Object.assign(new Error('fixture timeout'), { name: 'TimeoutError' }); };
  const start = Date.now(); await service.run(); const control = records.integration_sync.find(row => row._id === 'connex:control');
  assert.equal(control.error_code, 'CONNEX_TIMEOUT'); assert.equal(control.error_phase, 'checking_milestones');
  assert.ok(+control.retry_at - start >= 29000 && +control.retry_at - start < 40000); assert.equal(+control.lease_until, 0);
});

test('changed list fields and disappearing active opportunities schedule verified reads without resetting unchanged records', async () => {
  const { ConnexService } = require('../lib/connex-service'), { hash } = require('../lib/connex-store');
  const { opportunityId } = require('../lib/connex-policy');
  const ids = ['006TJ000013YBI9', '006TJ000013YBIA', '006TJ000013YBIB'].map(opportunityId);
  const signature = fields => hash(Object.fromEntries(['Opportunity Status','Dealer Sub-Status','Salesperson in charge','Account Name','Product of Interest','Opportunity Type'].map(field => [field, fields[field] || ''])));
  const before = { 'Opportunity Status': 'Distributed' }, records = { integration_sync: ids.map((recordId, priority_order) => ({
    _id: `connex:candidate:${recordId}`, kind: 'connex_candidate', dealership: 'South Morang Hyundai', recordId,
    last_read_at: new Date(), was_active: true, list_fingerprint: signature(before), priority_order,
  })) }, raw = fixtureDb(records), readIds = []; let unchangedWrites = 0;
  const db = { ...raw, collection(name) { const collection = raw.collection(name); return { ...collection, findOneAndUpdate: async (query, update, options) => {
    if (query._id === `connex:candidate:${ids[1]}`) unchangedWrites++;
    return collection.findOneAndUpdate(query, update, options);
  } }; } };
  const service = new ConnexService(async () => db, { configured: true, settings: { writes: true }, close: async () => {},
    discover: async () => ({ complete: false, activeAvailable: true, activeIds: ids.slice(0,2), records: [
      { recordId: ids[0], fields: { 'Opportunity Status': 'Accepted' } }, { recordId: ids[1], fields: before },
    ] }), read: async id => { readIds.push(id); return connexFixture({ recordId: id, stage: 'Accepted' }); },
  });
  await service.run();
  assert.deepEqual(readIds.sort(), [ids[0], ids[2]].sort());
  assert.equal(records.integration_sync.find(row => row.recordId === ids[2] && row.kind === 'connex_candidate').was_active, false);
  assert.equal(records.integration_sync.filter(row => row.kind === 'connex_record').length, 2);
  assert.equal(unchangedWrites, 0, 'unchanged source rows do not need individual round trips');
  assert.ok(records.integration_sync.find(row => row._id === `connex:candidate:${ids[1]}`).last_seen_at);
});
test('a failed database checkpoint cannot permanently latch the Connex worker as running', async () => {
  const { ConnexService } = require('../lib/connex-service'); const records = {}, raw = fixtureDb(records);
  const db = { ...raw, collection(name) { const collection = raw.collection(name); return { ...collection, findOneAndUpdate: async (query, update, options) => {
    if (query.lease_token && (update.$set?.phase === 'waiting_retry' || update.$set?.lease_until && +update.$set.lease_until === 0)) throw new Error('fixture database checkpoint unavailable');
    return collection.findOneAndUpdate(query, update, options);
  } }; } };
  const service = new ConnexService(async () => db, { configured: true, settings: { writes: true }, close: async () => {} });
  service.milestones = async () => { throw Object.assign(new Error('fixture timeout'), { name: 'TimeoutError' }); };
  await service.run(); assert.equal(service.running, false); assert.ok(service.lastFailure);
  const status = await service.status(db); assert.equal(status.running, false); assert.equal(status.errorCode, 'CONNEX_TIMEOUT');
});

test('failed first-time Connex reads are visible before a successful read checkpoint exists', async () => {
  const { ConnexService } = require('../lib/connex-service');
  const candidate = { _id: 'connex:candidate:first', kind: 'connex_candidate', dealership: 'South Morang Hyundai',
    last_read_at: new Date(0), read_attempts: 1, error: 'Source read needs retry.' };
  const db = fixtureDb({ integration_sync: [candidate] });
  const service = new ConnexService(async () => db, { configured: true, settings: { writes: true } });
  assert.equal((await service.status(db)).failedPulls, 1);
  candidate.error = null; candidate.read_attempts = 0;
  assert.equal((await service.status(db)).failedPulls, 0);
});
test('Connex manager approval retains the selected source loss category for the automatic outcome', async t => {
  const { request, records, user, app } = await api(t); user.site = 'South Morang Hyundai';
  app.locals.connex.client = { configured: true, settings: { writes: true } };
  const { ingestSnapshot } = require('../lib/connex-store'); const imported = await ingestSnapshot(fixtureDb(records), connexFixture());
  const path = `/leads/${imported.leadId}`;
  let result = await request(path + '/loss-request', { method: 'POST', body: JSON.stringify({ reason: 'Price exceeded the fixture budget', connexLostReason: 'Lost on Price' }) });
  assert.equal(result.status, 200, result.body.error); assert.equal(result.body.data.loss_review.connex_lost_reason, 'Lost on Price');
  result = await request(path + '/loss-review', { method: 'POST', body: JSON.stringify({ reviewId: result.body.data.loss_review.id, action: 'approve', notes: '', connexLostReason: 'Lost on Price' }) });
  assert.equal(result.status, 200, result.body.error);
  result = await request(path + '/connex/actions', { method: 'POST', body: JSON.stringify({ action: 'close_lost', recordId: connexFixture().recordId, requestId: 'approved-price-fixture' }) });
  assert.equal(result.status, 202, result.body.error); assert.equal(records.integration_sync.find(row => row.payload?.action === 'close_lost').payload.lostReason, 'Lost on Price');
});
test('Connex alert preferences deliver only opt-in own/site alerts and deduplicate daily escalations', async t => {
  const { request, records, user } = await api(t); user.site = 'South Morang Hyundai';
  const { ingestSnapshot } = require('../lib/connex-store'), { processConnexNotifications } = require('../lib/connex-notifications');
  const now = new Date(); await ingestSnapshot(fixtureDb(records), connexFixture({ createdAt: new Date(+now - 44 * 86400000).toISOString() }));
  const body = { newAlerts: true, escalations: true, email: true, sms: true, phone: '0412345678' };
  assert.equal((await request('/connex/notification-preferences', { method: 'PUT', body: JSON.stringify(body) })).status, 200);
  const sent = [], providers = { sendEmail: async x => sent.push(['email', x]), sms: { sendSms: async x => { sent.push(['sms', x]); return { status: 'queued' }; } } };
  const db = fixtureDb(records);
  await processConnexNotifications(db, providers, now); await processConnexNotifications(db, providers, now);
  assert.equal(sent.length, 2); assert.ok(sent.every(([, value]) => !(value.text || value.body).includes('Fixture Customer')));
  assert.equal(sent[0][1].to, user.email);
  assert.equal((await request('/connex/notification-preferences')).body.data.deliveries.length, 2);
  await ingestSnapshot(db, connexFixture({ recordId: require('../lib/connex-policy').opportunityId('006TJ000013YBIA'), createdAt: new Date(+now + 1000).toISOString() }));
  await processConnexNotifications(db, providers, new Date(+now + 2000));
  await processConnexNotifications(db, providers, new Date(+now + 3000));
  assert.equal(sent.length, 4, 'one new enquiry sends once on each opted-in channel; historical backfill is excluded');
  const pref = records.integration_sync.find(row => row.kind === 'connex_notification_preferences'); pref.preferences.email = false; pref.preferences.sms = false;
  await processConnexNotifications(db, providers, new Date(+now + 86400000)); assert.equal(sent.length, 4);
  user.site = 'South Morang Kia'; assert.equal((await request('/connex/notification-preferences')).status, 403);
});
test('Connex baselines do not bulk-write historical outcomes; new allocations queue and stale allocations fail safely', async () => {
  const { ConnexService } = require('../lib/connex-service'), { ingestSnapshot } = require('../lib/connex-store');
  const user = { _id: new ObjectId(), active: true, name: 'Fixture Salesperson', role: 'sales_consultant', site: 'South Morang Hyundai' };
  const records = { users: [user] }, db = fixtureDb(records); let writes = 0;
  const client = { configured: true, settings: { writes: true, detailBatch: 20 }, close: async () => {},
    apply: async () => { writes++; return connexFixture({ stage: 'Accepted' }); }, list: async () => ({ records: [], complete: true }) };
  const service = new ConnexService(async () => db, client);
  await ingestSnapshot(db, connexFixture()); const lead = records.leads[0];
  lead.status = 'sold'; await service.milestones(db); assert.equal(records.integration_sync.filter(r => r.kind === 'connex_job').length, 0);
  lead.status = 'following_up'; lead.owner_id = String(user._id); lead.assigned_by = 'manager';
  await service.milestones(db); const job = records.integration_sync.find(r => r.kind === 'connex_job'); assert.equal(job.payload.action, 'assign');
  lead.owner_id = String(new ObjectId());
  await service.run(); assert.equal(writes, 0); assert.equal(job.status, 'needs_attention');
});
test('Connex persistent retries retain failed jobs and interrupted notes require review rather than being reposted', async () => {
  const { ConnexService } = require('../lib/connex-service'), { ingestSnapshot } = require('../lib/connex-store');
  const records = {}, db = fixtureDb(records); let writes = 0;
  const service = new ConnexService(async () => db, { configured: true, settings: { writes: true }, close: async () => {},
    list: async () => ({ records: [], complete: true }), apply: async () => { writes++; throw new Error('provider unavailable'); } });
  await ingestSnapshot(db, connexFixture()); const lead = records.leads[0], record = records.integration_sync.find(r => r.kind === 'connex_record');
  await service.queue(db, lead, record, { action: 'accept', requestId: 'retry-fixture-123' });
  await service.queue(db, lead, record, { action: 'note', note: 'Test fixture only', requestId: 'note-fixture-123' });
  const note = records.integration_sync.find(r => r.payload?.action === 'note'); note.status = 'processing'; note.started_at = new Date(0);
  await service.run(); assert.equal(writes, 1); assert.equal(note.status, 'needs_attention');
  const retry = records.integration_sync.find(r => r.payload?.action === 'accept'); assert.equal(retry.status, 'retry'); assert.equal(retry.attempts, 1); assert.ok(retry.available_at > new Date());
});
test('Connex imports reveal details idempotently, preserve staff decisions and route mobile collisions to merge review', async () => {
  const { ingestSnapshot, sourceId } = require('../lib/connex-store');
  const records = {}, db = fixtureDb(records);
  const masked = connexFixture();
  await ingestSnapshot(db, masked); await ingestSnapshot(db, masked);
  await ingestSnapshot(db, { ...masked, recordId: masked.recordId.slice(0, 15) });
  assert.equal(records.leads.length, 1); const lead = records.leads[0];
  assert.equal(String(lead._id), String(sourceId(masked.recordId))); assert.equal(lead.customer_phone, '');
  await ingestSnapshot(db, connexFixture({ stage: 'Accepted', phone: '0412345678', email: 'fixture@example.test', vehicle: 'Tucson' }));
  assert.equal(records.leads.length, 1); assert.equal(lead.customer_phone, '+61412345678'); assert.equal(lead.status, 'following_up');
  lead.customer_name = 'Staff corrected'; lead.status = 'sold'; lead.booran_edited_fields = ['customer_name', 'status'];
  lead.owner_id = 'staff-owner'; lead.assigned_by = 'manager';
  await ingestSnapshot(db, connexFixture({ phone: '', name: 'Source name', stage: 'Distributed' }));
  assert.equal(lead.customer_name, 'Staff corrected'); assert.equal(lead.customer_phone, '+61412345678'); assert.equal(lead.status, 'sold'); assert.equal(lead.owner_id, 'staff-owner');
  const duplicate = await ingestSnapshot(db, connexFixture({ recordId: '006TJ000013W2CaYAK', phone: '0412345678' }));
  assert.equal(duplicate.outcome, 'merge_review'); assert.equal(records.leads.length, 1); assert.equal(records.lead_merge_requests.length, 1);
  await assert.rejects(ingestSnapshot(db, connexFixture({ dealerCode: 'OTHER' })), error => error.code === 'CONNEX_SCOPE');
});
test('Connex actions enforce ownership, unique requests, approved loss and persist verified source results', async t => {
  const { ingestSnapshot } = require('../lib/connex-store');
  const { request, records, user, app } = await api(t), service = app.locals.connex;
  user.site = 'South Morang Hyundai';
  let calls = 0, snapshot = connexFixture();
  service.client = { configured: true, settings: { writes: true, detailBatch: 20 },
    apply: async payload => { calls++; snapshot = { ...snapshot, stage: payload.action === 'close_lost' ? 'Closed Lost' : 'Accepted', phone: '0412987654' }; return snapshot; },
    list: async () => ({ records: [], complete: true }), read: async () => snapshot, close: async () => {} };
  const imported = await ingestSnapshot(fixtureDb(records), snapshot), lead = records.leads.find(row => String(row._id) === imported.leadId);
  const path = `/leads/${lead._id}/connex/actions`, input = { action: 'accept', recordId: snapshot.recordId, requestId: 'fixture-accept-123' };
  let result = await request(path, { method: 'POST', body: JSON.stringify(input) });
  assert.equal(result.status, 202, result.body.error);
  assert.equal((await request(path, { method: 'POST', body: JSON.stringify(input) })).body.data.id, result.body.data.id);
  assert.equal((await request(path, { method: 'POST', body: JSON.stringify({ ...input, action: 'qualify' }) })).status, 409);
  assert.equal((await request(path, { method: 'POST', body: JSON.stringify({ ...input, action: 'close_lost', requestId: 'fixture-loss-123' }) })).status, 409);
  await service.run(); assert.equal(calls, 1); assert.equal(lead.customer_phone, '+61412987654');
  assert.equal((await request(`/leads/${lead._id}/connex`)).body.data.jobs[0].status, 'done');
  user.role = 'sales_consultant'; lead.owner_id = 'another-salesperson';
  assert.equal((await request(`/leads/${lead._id}/connex`)).status, 404); assert.equal((await request('/connex/status')).status, 403);
  user.role = 'manager'; user.site = 'South Morang Kia';
  assert.equal((await request('/connex/status')).status, 403); assert.equal((await request(path, { method: 'POST', body: JSON.stringify(input) })).status, 403);
});
test('Connex notification emails queue verified portal reads without creating unverified or duplicate customer records', async () => {
  const { ingestLeadEmail } = require('../lib/inbound-lead-email');
  const records = {}, db = fixtureDb(records), message = { messageId: '<connex-fixture@example.test>', html: '<a href="https://connex-hmca.my.site.com/HMCADealerCommunity/s/opportunity/006TJ000013YBI9YAO">Lead</a>' };
  assert.equal((await ingestLeadEmail(db, 'new', message)).status, 'connex_queued');
  assert.equal((await ingestLeadEmail(db, 'new', message)).replay, true);
  assert.equal(records.leads, undefined); assert.equal(records.integration_sync.length, 1);
});

test('co-located integration state keeps logical ID namespaces, scoped manager reads and Nextgate checkpoints separate', async () => {
  const { withLeadState } = require('../lib/lead-state');
  const { scopedDatabase } = require('../lib/access');
  const records = { nexgate_sync: [{ _id: 'seller-checkpoint', last_success: new Date() }] };
  const db = withLeadState(fixtureDb(records), 'nexgate_sync');
  const site = 'South Morang Hyundai';
  for (const kind of ['lead_mobile_keys', 'lead_merge_requests', 'lead_source_links', 'lead_email_receipts', 'integration_sync']) {
    await db.collection(kind).findOneAndUpdate({ _id: 'shared-key' }, { $set: { dealership: site, status: 'open' } }, { upsert: true });
    assert.equal((await db.collection(kind).findOne({ _id: 'shared-key' }))._id, 'shared-key');
    assert.equal(await db.collection(kind).countDocuments({}), 1);
  }
  assert.equal(records.nexgate_sync.length, 6);
  const scoped = scopedDatabase(db, { id: 'manager', role: 'manager', site });
  assert.equal((await scoped.collection('lead_merge_requests').find({}).sort({ _id: 1 }).limit(5).toArray()).length, 1);
  const denied = scopedDatabase(db, { id: 'manager', role: 'manager', site: 'South Morang Kia' });
  assert.equal(await denied.collection('lead_merge_requests').countDocuments({}), 0);
  await db.collection('lead_source_links').updateMany({ _id: { $in: ['shared-key'] } }, { $set: { lead_id: 'primary' } });
  assert.equal((await db.collection('lead_source_links').findOne({ _id: 'shared-key' })).lead_id, 'primary');
  assert.equal(records.nexgate_sync[0]._id, 'seller-checkpoint');
  assert.equal(records.nexgate_sync[0].lead_id, undefined);
});

test('co-located appraisal archives support ObjectId reads, idempotent bulk imports and scoped contact updates without changing checkpoints', async () => {
  const { withLeadState } = require('../lib/lead-state'), { scopedDatabase } = require('../lib/access');
  const checkpoint = { _id: 'seller-checkpoint', last_success: new Date() };
  const records = { nexgate_sync: [checkpoint] }, db = withLeadState(fixtureDb(records), 'nexgate_sync');
  const id = new ObjectId(), site = 'South Morang Kia';
  const partner = { _id: id, dealership: site, kind: 'dealer', name: 'Fixture dealer', revision: 0 };
  const inserted = await db.collection('appraisal_partners').insertOne(partner);
  assert.equal(String(inserted.insertedId), String(id));
  const archive = { _id: id, dealership: site, kind: 'appraisal', source_sha256: 'fixture', version: 'v1', raw: { original: true } };
  const operations = [{ updateOne: { filter: { _id: id, version: 'v1' }, update: { $setOnInsert: archive }, upsert: true } }];
  await db.collection('iappraise_archive').bulkWrite(operations);
  await db.collection('iappraise_archive').bulkWrite(operations);
  assert.equal(await db.collection('iappraise_archive').countDocuments({}), 1);
  assert.equal((await db.collection('iappraise_archive').findOne({ _id: id })).raw.original, true);
  assert.equal((await db.collection('appraisal_partners').findOne({ _id: id })).name, 'Fixture dealer');
  assert.equal((await db.collection('iappraise_archive').find({ _id: { $in: [id] } }).sort({ _id: 1 }).limit(2).toArray()).length, 1);
  const visible = scopedDatabase(db, { id: 'manager', role: 'manager', site });
  await visible.collection('appraisal_partners').findOneAndUpdate({ _id: id, revision: 0 }, { $set: { name: 'Edited fixture' }, $inc: { revision: 1 } });
  assert.equal((await visible.collection('appraisal_partners').findOne({ _id: id })).revision, 1);
  const hidden = scopedDatabase(db, { id: 'manager', role: 'manager', site: 'South Morang Hyundai' });
  assert.equal(await hidden.collection('iappraise_archive').countDocuments({}), 0);
  assert.equal(records.nexgate_sync.length, 3); assert.equal(records.nexgate_sync[0], checkpoint);
  assert.ok(records.nexgate_sync.slice(1).every(row => row._id.startsWith('gs:') && row.gs_state_kind));
});

test('name and local/international mobile searches find the same scoped customer in both search entry points', async t => {
  const { request, records } = await api(t);
  records.leads[0].customer_name = 'Angela   Pokora';
  records.leads[0].customer_phone = '+61409002310';
  for (const search of ['angela pokora', '0409002310', '0409 002 310', '+61 409 002 310', '61409002310']) {
    assert.deepEqual((await request('/leads?search=' + encodeURIComponent(search))).body.data.map(row => row.id), [String(records.leads[0]._id)]);
    assert.deepEqual((await request('/unified/search?q=' + encodeURIComponent(search))).body.data.leads.map(row => row.id), [String(records.leads[0]._id)]);
  }
  records.leads[2].customer_phone = records.leads[0].customer_phone;
  assert.equal((await request('/leads?search=0409002310')).body.data.length, 1);
  records.leads[0].customer_name = 'Angel Pokora';
  records.leads[0].customer_name_aliases = ['Angela Pokora'];
  for (const search of ['Angel Pokora', 'Angela Pokora']) {
    assert.deepEqual((await request('/unified/search?q=' + encodeURIComponent(search))).body.data.leads.map(row => row.id), [String(records.leads[0]._id)]);
    assert.deepEqual((await request('/leads?search=' + encodeURIComponent(search))).body.data.map(row => row.id), [String(records.leads[0]._id)]);
  }
});

test('duplicate mobiles block create and edit, escalate to managers and do not expose another salesperson customer', async t => {
  const { request, records, user } = await api(t);
  const lead = records.leads[0]; lead.customer_phone = '+61409002310'; lead.owner_id = 'other';
  const input = { name: 'Existing customer', phone: '0409002310', dealership: lead.dealership_name };
  let response = await request('/prospects', { method: 'POST', body: JSON.stringify(input) });
  assert.equal(response.status, 409); assert.equal(response.body.mergeRequested, true);
  assert.equal(response.body.existingLeadId, String(lead._id)); assert.equal(records.leads.length, 3);
  assert.equal((await request('/merge-requests')).body.pagination.total, 1);
  user.role = 'sales_consultant';
  response = await request('/prospects', { method: 'POST', body: JSON.stringify(input) });
  assert.equal(response.status, 409); assert.equal(response.body.existingLeadId, undefined);
  assert.equal((await request('/merge-requests')).status, 403);
  user.role = 'manager';
  records.leads[1].dealership_name = lead.dealership_name;
  response = await request(`/leads/${records.leads[1]._id}`, { method: 'PATCH', body: JSON.stringify({ customer_phone: '0409002310' }) });
  assert.equal(response.status, 409); assert.equal(records.leads[1].customer_phone, undefined);
  assert.equal((await request('/prospects', { method: 'POST', body: JSON.stringify({ ...input, phone: '0412345678' }) })).status, 201, 'walk-ins can be saved before their email is known');
});

test('manager merge transfers missing details, all linked work and notes while retaining primary decisions and SMS idempotency', async t => {
  let sends = 0;
  const { request, records, user } = await api(t, { sms: { sendSms: async () => { sends++; return { status: 'queued' }; } } });
  const primary = records.leads[0]; primary.customer_phone = '+61412345678'; primary.customer_email = ''; primary.owner_id = String(user._id);
  primary.owner_name = user.name; primary.status = 'following_up'; primary.diary_entries = [{ author: 'Primary', date: '2026-11-01', note: 'Primary note' }];
  const secondary = { _id: new ObjectId(), deal_id: 'DEALERSOCKET-10876-fixture', dealership_name: primary.dealership_name,
    customer_name: 'Alice', customer_phone: '0412 345 678', customer_email: 'alice@example.com', status: 'lost', owner_id: 'old-owner',
    source: 'DealerSocket', sms_campaign: { active: true, snapshot_at: '2026-11-11T09:00:00Z' }, notes: 'Secondary description',
    diary_entries: [{ author: 'Secondary', date: '2026-11-02', note: 'Secondary note' }] };
  records.leads.push(secondary);
  const oldId = String(secondary._id), mainId = String(primary._id), site = primary.dealership_name;
  for (const name of ['deals', 'deliveries', 'appraisals', 'sales_alerts']) records[name] = [{ _id: new ObjectId(), lead_id: oldId, dealership: site, owner_id: 'old-owner' }];
  records.sales_tasks = [{ _id: new ObjectId(), lead_id: oldId, dealership: site, status: 'open', assignee_id: 'old-owner' },
    { _id: new ObjectId(), lead_id: oldId, dealership: site, status: 'completed', assignee_id: 'old-owner' }];
  records.appointments = [{ _id: new ObjectId(), leadId: secondary.deal_id, dealership: site }];
  records.message_media = [{ _id: new ObjectId(), lead_id: oldId, dealership_name: site, status: 'ready' }];
  const requestId = '11111111-1111-4111-8111-111111111111';
  records.customer_messages = [{ _id: createHash('sha256').update(`${oldId}:${requestId}`).digest('hex'), lead_id: oldId, dealership_name: site,
    status: 'queued', body: 'Hello', phone: '+61412345678', fingerprint: createHash('sha256').update(JSON.stringify(['Hello', []])).digest('hex') }];
  const merge = (id = mainId) => request(`/leads/${id}/merge`, { method: 'POST', body: JSON.stringify({ duplicateId: oldId }) });
  const status = (id = mainId) => request(`/leads/${id}/merge-status?duplicateId=${oldId}`);
  const pending = await status();
  assert.equal(pending.status, 200); assert.equal(pending.body.data, null);
  const result = await merge();
  assert.equal(result.status, 200, result.body.error); assert.equal(result.body.data.email, 'alice@example.com');
  assert.equal(primary.status, 'following_up'); assert.equal(primary.owner_id, String(user._id)); assert.equal(secondary.merged_into, mainId);
  assert.ok(primary.diary_entries.some(row => row.note === 'Primary note'));
  assert.ok(primary.diary_entries.some(row => row.note === 'Secondary note'));
  assert.ok(primary.diary_entries.some(row => row.note === 'Secondary description'));
  const confirmed = await status();
  assert.equal(confirmed.status, 200); assert.deepEqual(confirmed.body.data, result.body.data);
  const repeated = await merge();
  assert.equal(repeated.status, 200); assert.deepEqual(repeated.body.data, result.body.data);
  assert.equal(primary.diary_entries.filter(row => row.note.startsWith('Merged secondary')).length, 1);
  const other = { _id: new ObjectId(), dealership_name: site, customer_phone: primary.customer_phone };
  const foreign = { _id: new ObjectId(), dealership_name: 'South Morang Kia' };
  records.leads.push(other, foreign);
  assert.equal((await status(other._id)).status, 409);
  assert.equal((await merge(other._id)).status, 409);
  assert.equal((await status(foreign._id)).status, 404);
  records.leads.splice(-2);
  for (const name of ['deals', 'deliveries', 'appraisals', 'sales_alerts', 'sales_tasks', 'customer_messages', 'message_media']) assert.ok(records[name].every(row => row.lead_id === mainId));
  assert.equal(records.sales_tasks[0].assignee_id, String(user._id)); assert.equal(records.sales_tasks[1].assignee_id, 'old-owner');
  assert.equal(records.appointments[0].leadId, mainId);
  assert.equal((await request(`/leads/${oldId}`)).body.data.id, mainId);
  assert.equal((await request('/leads?source=DealerSocket')).body.data.length, 1);
  const retried = await request(`/leads/${mainId}/messages`, { method: 'POST', body: JSON.stringify({ body: 'Hello', media_ids: [], request_id: requestId }) });
  assert.equal(retried.status, 200); assert.equal(sends, 0, 'a merge cannot resend an already recorded SMS attempt');
  user.role = 'sales_consultant';
  assert.equal((await status()).status, 403);
  assert.equal((await merge()).status, 403);
});

test('inbound New and Used email is authenticated, idempotent, unassigned and queues duplicate phones for manager resolution', async t => {
  const saved = process.env.HYUNDAI_INBOUND_EMAIL_SECRET;
  process.env.HYUNDAI_INBOUND_EMAIL_SECRET = 'mail-fixture-secret-'.repeat(3);
  t.after(() => { if (saved === undefined) delete process.env.HYUNDAI_INBOUND_EMAIL_SECRET; else process.env.HYUNDAI_INBOUND_EMAIL_SECRET = saved; });
  const { request, records } = await api(t);
  const input = { messageId: '<fixture-1@example.test>', to: 'SMHYNew@goodshowroom.com', subject: 'Vehicle enquiry',
    text: 'Customer Name: Email Customer\nMobile: 0412 345 678\nEmail: customer@example.com\nVehicle: Tucson' };
  const post = (category, body, authenticated = true) => request('/integrations/inbound-email/' + category, { method: 'POST',
    headers: authenticated ? { authorization: 'Bearer ' + process.env.HYUNDAI_INBOUND_EMAIL_SECRET } : {}, body: JSON.stringify(body) });
  assert.equal((await post('new', input, false)).status, 403);
  assert.equal((await post('new', input)).status, 200);
  assert.equal((await post('new', input)).body.data.replay, true);
  const lead = records.leads.find(row => row.source === 'Inbound Email');
  assert.equal(lead.owner_id, null); assert.equal(lead.status, 'new_lead'); assert.equal(lead.inbound_email.category, 'new');
  assert.equal(lead.customer_email, 'customer@example.com');
  const before = records.leads.length;
  const duplicate = await post('used', { ...input, text:input.text.replace('Email Customer','Different Customer'), to: 'SMHYUsed@goodshowroom.com', messageId: '<fixture-2@example.test>' });
  assert.equal(duplicate.body.data.status, 'merge_review'); assert.equal(records.leads.length, before);
  const review = (await request('/merge-requests')).body.data[0];
  const resolved = await request(`/merge-requests/${review.id}/resolve`, { method: 'POST', body: JSON.stringify({ primaryId: String(lead._id), confirmed: true, expectedUpdatedAt: review.updatedAt }) });
  assert.equal(resolved.status, 200, resolved.body.error); assert.equal(records.leads.length, before);
  assert.equal((await request('/merge-requests')).body.pagination.total, 0);
  assert.equal((await post('new', { ...input, to: 'outside@example.com' })).status, 400);
});

test('ADF intake is unassigned, uses stable website identity across resends and scopes mailbox receipt counts', async t => {
  const { ingestLeadEmail } = require('../lib/inbound-lead-email');
  const xml = require('node:fs').readFileSync(require('node:path').join(__dirname, 'fixtures/hyundai-website-lead.xml'), 'utf8');
  const { request, records } = await api(t);
  const db = fixtureDb(records);
  const first = await ingestLeadEmail(db, 'new', { messageId: '<adf-first@example.test>', text: xml });
  assert.equal(first.status, 'imported');
  const count = records.leads.length;
  const replay = await ingestLeadEmail(db, 'new', { messageId: '<adf-resend@example.test>', text: xml.replace('status="new"', 'status="resend"') });
  assert.equal(replay.replay, true); assert.equal(replay.leadId, first.leadId); assert.equal(records.leads.length, count);
  const review = await ingestLeadEmail(db, 'used', { messageId: '<bad-adf@example.test>', text: xml.replace('</adf>', '') });
  assert.equal(review.status, 'needs_review'); assert.equal(records.leads.length, count);
  const lead = records.leads.find(row => String(row._id) === first.leadId);
  assert.equal(lead.owner_id, null); assert.equal(lead.inbound_email.format, 'adf');
  const listed = await request('/leads?dealership=South%20Morang%20Hyundai&source=Inbound%20Email&assignment=unassigned&status=new_lead');
  assert.equal(listed.body.pagination.total, 1);
  const status = await request('/integrations/lead-status');
  assert.equal(status.body.data.email.find(inbox => inbox.category === 'new').imported, 2);
  assert.equal(status.body.data.email.find(inbox => inbox.category === 'used').needsReview, 1);
});

test('IMAP polling keeps messages unread and continues past malformed XML to an attached valid lead', async () => {
  const { pollLeadEmail } = require('../lib/inbound-lead-email');
  const xml = require('node:fs').readFileSync(require('node:path').join(__dirname, 'fixtures/hyundai-website-lead.xml'), 'utf8');
  const mime = [
    'Message-ID: <invalid-adf@example.test>\r\nContent-Type: text/plain\r\n\r\n<adf><prospect>',
    ['Message-ID: <attached-adf@example.test>', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="fixture"', '',
      '--fixture', 'Content-Type: text/plain', '', 'Please see the lead attachment.', '--fixture',
      'Content-Type: application/xml; name="lead.xml"', 'Content-Disposition: attachment; filename="lead.xml"', '', xml, '--fixture--', ''].join('\r\n'),
  ];
  const records = {}, client = { mailbox: { uidValidity: 42 }, on() {}, async connect() {}, async logout() {},
    async getMailboxLock(name, options) { assert.equal(name, 'INBOX'); assert.deepEqual(options, { readOnly: true }); return { release() {} }; }, async search() { return [1, 2]; },
    async fetchOne(uid, fields, options) { assert.deepEqual(options, { uid: true }); assert.equal(fields.markSeen, undefined);
      return fields.size ? { size: mime[uid - 1].length } : { source: Buffer.from(mime[uid - 1]) }; },
  };
  await pollLeadEmail(fixtureDb(records), { HYUNDAI_INBOUND_NEW_PASSWORD: 'fixture-only' }, () => client);
  assert.equal(records.leads.length, 1); assert.equal(records.leads[0].customer_name, 'Test User');
  assert.equal(records.lead_email_receipts.length, 2);
  assert.equal(records.lead_email_receipts.find(row => row.status === 'needs_review').address, 'SMHYNew@goodshowroom.com');
  assert.equal(records.integration_sync[0].last_uid, 2); assert.equal(records.integration_sync[0].error, null);
});

test('merging different mobiles retains both search identities and prevents either mobile being recreated', async t => {
  const { request, records } = await api(t);
  const primary = records.leads[0]; primary.customer_phone = '+61412345678';
  const secondary = { _id: new ObjectId(), dealership_name: primary.dealership_name, customer_name: 'Same customer', customer_phone: '+61499999999' };
  records.leads.push(secondary);
  const path = `/leads/${primary._id}/merge`;
  assert.equal((await request(path, { method: 'POST', body: JSON.stringify({ duplicateId: String(secondary._id) }) })).status, 409);
  assert.equal((await request(path, { method: 'POST', body: JSON.stringify({ duplicateId: String(secondary._id), confirmSameCustomer: true }) })).status, 200);
  assert.deepEqual(primary.alternate_phones, ['+61499999999']);
  assert.deepEqual((await request('/leads?search=0499999999')).body.data.map(row => row.id), [String(primary._id)]);
  assert.equal((await request('/prospects', { method: 'POST', body: JSON.stringify({ name: 'Attempted duplicate', phone: '0499999999', dealership: primary.dealership_name }) })).status, 409);
  const review = (await request('/merge-requests')).body.data[0];
  const resolved = await request(`/merge-requests/${review.id}/resolve`, { method: 'POST', body: JSON.stringify({ primaryId: String(primary._id), confirmed: true, expectedUpdatedAt: review.updatedAt }) });
  assert.equal(resolved.status, 200, 'manager reviews must also accept an alternate mobile previously confirmed on the primary: ' + resolved.body.error);
  assert.equal(resolved.body.data.id, String(primary._id));
});

test('resolving a mobile-edit collision retires the existing secondary instead of leaving two live customers', async t => {
  const { request, records } = await api(t);
  const primary = records.leads[0]; primary.customer_phone = '+61412345678';
  const secondary = { _id: new ObjectId(), dealership_name: primary.dealership_name, customer_name: 'Same customer', customer_phone: '+61499999999', notes: 'Keep this history' };
  records.leads.push(secondary);
  assert.equal((await request(`/leads/${secondary._id}`, { method: 'PATCH', body: JSON.stringify({ customer_phone: '0412345678' }) })).status, 409);
  const review = (await request('/merge-requests')).body.data[0];
  const result = await request(`/merge-requests/${review.id}/resolve`, { method: 'POST', body: JSON.stringify({ primaryId: String(primary._id), confirmed: true, expectedUpdatedAt: review.updatedAt }) });
  assert.equal(result.status, 200, result.body.error);
  assert.equal(secondary.merged_into, String(primary._id));
  assert.ok(primary.diary_entries.some(row => row.note === 'Keep this history'));
  assert.deepEqual(primary.alternate_phones, ['+61499999999']);
});

test('MongoDB videos uploaded before per-file chunk sizes remain readable across their legacy boundary', async () => {
  const { createMongoMediaStorage } = require('../lib/mongo-media-storage');
  const records = {}, storage = createMongoMediaStorage(async () => fixtureDb(records));
  const media = { _id: new ObjectId(), size: 2 * 1024 * 1024 + 4 };
  const bytes = Buffer.alloc(media.size, 8); bytes[media.size - 1] = 9;
  records.message_media_chunks = [
    { _id: `${media._id}:0`, index: 0, size: 2 * 1024 * 1024, data: bytes.subarray(0, 2 * 1024 * 1024) },
    { _id: `${media._id}:1`, index: 1, size: 4, data: bytes.subarray(2 * 1024 * 1024) },
  ];
  await storage.complete(media);
  assert.deepEqual(await storage.readRange(media, 2 * 1024 * 1024 - 2, media.size - 1), bytes.subarray(2 * 1024 * 1024 - 2));
  await assert.rejects(storage.prepare(media), { status: 503 });
  await assert.rejects(storage.uploadChunk(media, 0, bytes.subarray(0, 2 * 1024 * 1024)), { status: 503 });
  assert.equal(records.message_media_chunks.length, 2);
});

test('numeric DealerSocket IDs and numbered stages import verified email and protect it on empty source replays', async () => {
  const records = {}, sourceRecords = { south_morang_prospects: [{ id: 801, contactId: 902, site: 10876, franchise: 'South Morang Hyundai New Cars',
    name: 'Fixture Customer', status: '0 - Unqualified', capturedAt: '2026-11-12T00:00:00Z' }],
    contacts: [{ dealerSocketContactId: 902, firstName: 'Fixture', lastName: 'Customer', mobile: '0412345678', email: 'fixture@example.test' }] };
  const target = fixtureDb(records), source = fixtureDb(sourceRecords);
  let result = await syncSmsCampaign(target, source);
  assert.equal(result.opportunities.status, 'fulfilled', result.opportunities.reason?.message);
  const lead = records.leads[0];
  assert.equal(lead.status, 'new_lead'); assert.equal(lead.customer_email, 'fixture@example.test');
  assert.equal(lead.customer_phone, '+61412345678');
  sourceRecords.contacts[0].email = '';
  sourceRecords.south_morang_prospects[0].status = '6 - Sold';
  result = await syncSmsCampaign(target, source);
  assert.equal(result.opportunities.status, 'fulfilled', result.opportunities.reason?.message);
  assert.equal(lead.customer_email, 'fixture@example.test'); assert.equal(lead.status, 'sold'); assert.equal(lead.sms_campaign.active, false);
});

test('dashboard queue pages preserve complete totals, pending losses and dealership scope', async t => {
  const { request, records } = await api(t);
  const old = '2026-01-01T01:00:00Z';
  const now = new Date().toISOString();
  records.leads = Array.from({ length: 13 }, (_, index) => ({
    _id: new ObjectId(), customer_name: `Prospect ${index}`, dealership_name: 'South Morang Hyundai',
    status: index === 12 ? 'lost' : 'following_up', created_at: old,
    ...(index === 1 ? { owner_id: String(records.users[0]._id), owner_name: records.users[0].name } : {}),
    ...(index === 2 ? { loss_review: { status: 'pending', reason: 'Review' } } : {}),
    ...(index === 3 ? { last_activity_at: now } : {}),
    ...(index === 5 ? { loss_review: { status: 'approved', reviewed_at: '2099-01-01T00:00:00Z' } } : {}),
    source: 'DealerSocket', sms_campaign: { active: index !== 4, snapshot_at: now },
  }));
  records.leads.push({ _id: new ObjectId(), dealership_name: 'Other', status: 'following_up' });
  const full = (await request('/daily-oversight?rooftop=South%20Morang')).body.data;
  const first = (await request('/daily-oversight?rooftop=South%20Morang&queuePage=1')).body.data;
  assert.deepEqual(first.summary, full.summary);
  assert.deepEqual(first.members, full.members);
  assert.deepEqual(first.losses, full.losses);
  assert.deepEqual(first.dealerSocket, full.dealerSocket);
  assert.equal(first.unassigned.length, 5);
  assert.equal(first.unassignedPagination.total, full.unassigned.length);
  const second = (await request('/daily-oversight?rooftop=South%20Morang&queuePage=2')).body.data;
  assert.equal(second.unassigned.length, 5);
  assert.equal(new Set([...first.unassigned, ...second.unassigned].map(lead => lead.id)).size, 10);
  assert.deepEqual(second.summary, full.summary);
  const beyond = (await request('/daily-oversight?rooftop=South%20Morang&queuePage=999')).body.data;
  assert.equal(beyond.unassigned.length, 0);
  assert.deepEqual(beyond.summary, full.summary);
  records.users[0].role = 'sales_consultant';
  const scoped = (await request('/daily-oversight?queuePage=1')).body.data;
  assert.equal(scoped.unassignedPagination.total, 0);
  assert.equal(scoped.summary.activeProspects, 1);
});

test('incoming replies sync with pagination, exact app correlation, old phone and deduplication', async (t) => {
  let events = [], calls = [];
  const { request, records } = await api(t, { sms: { configured: () => true, listInbound: async options => { calls.push(options); return { results: events.slice(options.offset, options.offset + 1), total: events.length }; } } });
  const lead = records.leads[0];
  lead.customer_phone = '+61400000000';
  const outgoing = { _id: 'app-attempt', lead_id: String(lead._id), dealership_name: lead.dealership_name, phone: '+61412345678', provider_message_id: 'out-1', created_at: '2026-10-01T00:00:00Z', status: 'delivered', body: 'Hello' };
  records.customer_messages = [outgoing];
  const reply = { message_id: 'reply-1', from: '0412 345 678', to: '61499990000', message: 'Yes please', type: 'inbound', received_at: '2026-10-02 01:00:00', original_message_id: 'out-1', original_custom_ref: 'app-attempt' };
  events = [reply, { ...reply, message_id: 'foreign', original_message_id: 'delivery-centre', original_custom_ref: 'foreign' }, { ...reply, message_id: 'wrong-phone', from: '61400000000' }, { ...reply, message_id: 'conflict', original_message_id: 'foreign' }];
  let response = await request(`/leads/${lead._id}/messages`);
  assert.equal(response.status, 200);
  assert.equal(response.body.pagination.total, 2);
  assert.equal(calls.length, 4);
  assert.equal(calls[0].from, '2026-10-01');
  const incoming = response.body.data.messages.find(row => row.direction === 'inbound');
  assert.equal(incoming.body, 'Yes please');
  assert.equal(incoming.status, 'received');
  assert.equal(incoming.source, 'Sales Floor');
  assert.equal(incoming.phone, '+61412345678');
  assert.equal(incoming.created_at, '2026-10-02T01:00:00.000Z');
  assert.equal(lead.diary_entries.length, 1);
  await request(`/leads/${lead._id}/messages`);
  assert.equal(calls.length, 4, 'successful sync is cached');
  lead.sms_inbound_synced_at = '2026-10-01T00:00:00Z';
  await request(`/leads/${lead._id}/messages`);
  assert.equal(records.customer_messages.length, 2);
  assert.equal(lead.diary_entries.length, 1, 'repeated inbox reads do not duplicate diary entries');
  assert.equal((await request(`/leads/${records.leads[2]._id}/messages`)).status, 404);
});

test('inbox outage preserves saved history, reports warning, and retries without advancing sync', async (t) => {
  let fail = true;
  const { request, records } = await api(t, { sms: { configured: () => true, listInbound: async () => { if (fail) throw new Error('provider outage'); return { results: [], total: 0 }; } } });
  const lead = records.leads[0];
  records.customer_messages = [{ _id: 'attempt', lead_id: String(lead._id), dealership_name: lead.dealership_name, phone: '+61412345678', body: 'Saved', status: 'delivered', created_at: '2026-10-01T00:00:00Z' }];
  const result = await request(`/leads/${lead._id}/messages`);
  assert.equal(result.body.data.messages[0].body, 'Saved');
  assert.match(result.body.data.history_warning, /Incoming messages/);
  assert.equal(lead.sms_inbound_synced_at, undefined);
  fail = false;
  assert.equal((await request(`/leads/${lead._id}/messages`)).body.data.history_warning, undefined);
  assert.ok(lead.sms_inbound_synced_at);
});
const equal = (a, b) => a instanceof ObjectId || b instanceof ObjectId ? String(a) === String(b) : a instanceof Date || b instanceof Date ? +new Date(a) === +new Date(b) : a === b;
function evaluate(row, value, variables = {}) {
  if (value === '$$ROOT') return row;
  if (typeof value === 'string' && value.startsWith('$$')) return read(variables, value.slice(2));
  if (typeof value === 'string' && value.startsWith('$')) return read(row, value.slice(1));
  if (Array.isArray(value)) return value.map(item => evaluate(row, item, variables));
  if (!value || typeof value !== 'object' || value instanceof Date || value instanceof ObjectId) return value;
  const [operator, args] = Object.entries(value)[0] || [];
  const values = () => evaluate(row, args, variables);
  switch (operator) {
    case '$convert': {
      const input = evaluate(row, args.input, variables);
      if (args.to === 'date') return input == null ? args.onNull : Number.isFinite(+new Date(input)) ? new Date(input) : args.onError;
      return ObjectId.isValid(input) ? new ObjectId(input) : args.onError;
    }
    case '$literal': return args;
    case '$eq': { const [a, b] = values(); return equal(a, b); }
    case '$ne': { const [a, b] = values(); return !equal(a, b); }
    case '$gte': { const [a, b] = values(); return a >= b; }
    case '$lt': { const [a, b] = values(); return a < b; }
    case '$in': { const [item, choices] = values(); return choices.some(choice => equal(item, choice)); }
    case '$map': return evaluate(row, args.input, variables).map(item => evaluate(row, args.in, { ...variables, [args.as || 'this']: item }));
    case '$anyElementTrue': return values()[0].some(Boolean);
    case '$and': return values().every(Boolean);
    case '$or': return values().some(Boolean);
    case '$max': return values().filter(item => item != null).sort((a, b) => a < b ? -1 : a > b ? 1 : 0).at(-1) ?? null;
    case '$cond': return evaluate(row, args[evaluate(row, args[0], variables) ? 1 : 2], variables);
    case '$ifNull': { const [item, fallback] = values(); return item ?? fallback; }
    default: return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, evaluate(row, item, variables)]));
  }
}
function aggregateRows(rows, pipeline, records) {
  let result = rows;
  for (const stage of pipeline) {
    const [operator, specification] = Object.entries(stage)[0];
    switch (operator) {
      case '$match': result = result.filter(row => matches(row, specification)); break;
      case '$set': result = result.map(row => ({ ...row, ...evaluate(row, specification) })); break;
      case '$lookup': result = result.map(row => ({ ...row, [specification.as]:
        (records[specification.from] || []).filter(other => equal(read(row, specification.localField), read(other, specification.foreignField))) })); break;
      case '$unwind': {
        const field = specification.slice(1);
        result = result.flatMap(row => (read(row, field) || []).map(item => ({ ...row, [field]: item })));
        break;
      }
      case '$replaceRoot': result = result.map(row => evaluate(row, specification.newRoot)); break;
      case '$project': result = result.map(row => Object.fromEntries(Object.entries(specification)
        .filter(([key, include]) => include && read(row, key) !== undefined).map(([key]) => [key, read(row, key)]))); break;
      case '$facet': result = [Object.fromEntries(Object.entries(specification)
        .map(([key, stages]) => [key, aggregateRows(result, stages, records)]))]; break;
      case '$count': result = result.length ? [{ [specification]: result.length }] : []; break;
      case '$limit': result = result.slice(0, specification); break;
      case '$skip': result = result.slice(specification); break;
      case '$sort': result = [...result].sort((a, b) => {
        for (const [field, direction] of Object.entries(specification)) {
          if (read(a, field) < read(b, field)) return -direction;
          if (read(a, field) > read(b, field)) return direction;
        }
        return 0;
      }); break;
      case '$group': {
        const groups = new Map();
        for (const row of result) {
          const id = evaluate(row, specification._id) ?? null;
          const key = JSON.stringify(id);
          if (!groups.has(key)) groups.set(key, { row: { _id: id }, averages: {} });
          const group = groups.get(key);
          for (const [field, accumulator] of Object.entries(specification)) {
            if (field === '_id') continue;
            const [operation, input] = Object.entries(accumulator)[0];
            const value = evaluate(row, input);
            if (operation === '$first' && !Object.hasOwn(group.row, field)) group.row[field] = value;
            else if (operation === '$sum') group.row[field] = (group.row[field] || 0) + (typeof value === 'number' ? value : 0);
            else if (operation === '$max' && (group.row[field] == null || value > group.row[field])) group.row[field] = value;
            else if (operation === '$avg' && typeof value === 'number') {
              const average = group.averages[field] ||= { sum: 0, count: 0 };
              average.sum += value; average.count++;
            }
          }
        }
        result = [...groups.values()].map(group => ({ ...group.row, ...Object.fromEntries(
          Object.entries(group.averages).map(([field, average]) => [field, average.sum / average.count])) }));
        break;
      }
      default: throw new Error(`Unimplemented fixture aggregation ${operator}`);
    }
  }
  return result;
}

function matches(record, query) {
  return Object.entries(query).every(([field, value]) => {
    if (field === '$and') return value.every((part) => matches(record, part));
    if (field === '$or') return value.some((part) => matches(record, part));
    if (field === '$nor') return !value.some((part) => matches(record, part));
    const actual = read(record, field);
    if (value instanceof RegExp) return typeof actual === 'string' && value.test(actual);
    if (value && typeof value === 'object' && !(value instanceof ObjectId) && !(value instanceof Date)) {
      return Object.entries(value).every(([operator, expected]) => {
        switch (operator) {
          case '$eq': return JSON.stringify(actual) === JSON.stringify(expected);
          case '$regex': return (Array.isArray(actual) ? actual : [actual]).some(item => typeof item === 'string' && new RegExp(expected, value.$options).test(item));
          case '$options': return true;
          case '$exists': return (actual !== undefined) === expected;
          case '$type': return typeof actual === expected;
          case '$gt': return actual > expected;
          case '$gte': return actual >= expected;
          case '$lt': return actual < expected;
          case '$lte': return actual <= expected;
          case '$ne': return !equal(actual, expected) && !(Array.isArray(actual) && actual.some(item => equal(item, expected)));
          case '$in': return (Array.isArray(actual) ? actual : [actual]).some(value => expected.some((item) => item === null ? value == null : equal(value, item)));
          case '$nin': return expected.every((item) => !equal(actual, item));
          default: throw new Error(`Unimplemented fixture operator ${operator}`);
        }
      });
    }
    return value === null ? actual == null : Array.isArray(actual) ? actual.some(item => equal(item, value)) : equal(actual, value);
  });
}
// In-memory storage exercises the real Express/auth/scoping/query/validation layers.
// It deliberately implements only the Mongo operations used by these HTTP scenarios.
test('Virtual Yard repeat imports preserve CRM edits and queue conflicting identities', async () => {
  const { importSnapshot, SITE } = require('../lib/virtualyard');
  const records = {}, db = fixtureDb(records);
  const lead = { id: '123', type: 'lead', site: SITE, stage: 0, customer: { name: 'Virtual Buyer', phone: '0412345678', email: 'vy@example.test' },
    vehicle: { description: 'BYD Seal', stock: 'V123' }, status: 'New', notes: 'Source enquiry' };
  const snapshot = { version: 1, dealership: SITE, scrapedAt: '2026-11-27T00:00:00Z', leads: [lead], testDrives: [] };
  assert.equal((await importSnapshot(db, snapshot)).inserted, 1);
  const stored = records.leads[0];
  Object.assign(stored, { notes: 'Staff note', owner_id: 'staff-1', status: 'sold', customer_phone: '+61400000000', booran_opted_out: true });
  lead.notes = 'Provider changed note'; lead.status = 'Lost';
  assert.equal((await importSnapshot(db, snapshot)).inserted, 0);
  assert.equal(records.leads.length, 1);
  assert.equal(stored.notes, 'Staff note'); assert.equal(stored.owner_id, 'staff-1');
  assert.equal(stored.status, 'sold'); assert.equal(stored.customer_phone, '+61400000000'); assert.equal(stored.booran_opted_out, true);
  assert.equal(stored.external.virtualyard.notes, 'Provider changed note');
  snapshot.leads = [{ ...lead, id: '124', customer: { name: 'Different Person', phone: '+61400000000', email: 'different@example.test' } }];
  await importSnapshot(db, snapshot);
  assert.equal(records.leads.length, 1);
  assert.equal(records.lead_merge_requests.length, 1);
});

test('Virtual Yard manager status is dealership scoped and never returns session material', async t => {
  const { request, records, user } = await api(t); user.site = 'BYD South Morang';
  records.integration_sync = [
    { _id: 'vy', kind: 'virtualyard', dealership: user.site, status: 'provider_blocked', error: 'Provider access required', cookie: 'private-session', sourceRecords: 12 },
    { _id: 'other', kind: 'virtualyard', dealership: 'South Morang Hyundai', sourceRecords: 500 },
  ];
  const result = await request('/integrations/lead-status?rooftop=BYD%20South%20Morang');
  assert.equal(result.status, 200);
  assert.equal(result.body.data.states.length, 1);
  assert.equal(result.body.data.states[0].status, 'provider_blocked');
  assert.equal(result.body.data.states[0].sourceRecords, 12);
  assert.ok(!JSON.stringify(result.body).includes('private-session'));
});

test('Virtual Yard CSV details preserve source columns and enforce record access', async t => {
  const { SITE, KIND, archiveKey } = require('../lib/virtualyard-source');
  const { request, records, user } = await api(t);
  user.site = SITE;
  const lead = records.leads[0];
  lead.dealership_name = SITE;
  lead.source_refs = [{ external: { virtualyard: { lead_id: '12345' } } }];
  const booking = { _id: new ObjectId(), dealership: SITE, type: 'Test Drive', virtualyard: { id: '54321' } };
  records.appointments = [booking];
  const exports = [{ file: 'fixture.csv', row: 2 }];
  const fields = { Prospect: 'Example Buyer', Vehicle: 'BYD Seal $59,990', Forms: '', Tags: 'Web', Status: 'NEW' };
  const drive = { Id: '54321', Details: 'Example Buyer\nBYD Seal', Lead: 'Linked enquiry', Tags: '', Status: 'Confirmed' };
  records.integration_sync = [
    { _id: archiveKey('lead', '12345'), kind: KIND, dealership: SITE, records: { 12345: { fields, exports }, 12377: { fields: { Prospect: 'different customer' }, exports } } },
    { _id: archiveKey('test_drive', '54321'), kind: KIND, dealership: SITE, records: { 54321: { fields: drive, exports } } },
  ];
  const leadPath = `/leads/${lead._id}/virtualyard-source`;
  const drivePath = `/appointments/${booking._id}/virtualyard-source`;
  const savedLead = await request(leadPath);
  assert.equal(savedLead.status, 200);
  assert.deepEqual(savedLead.body.data, [{ id: '12345', fields, exports }]);
  assert.deepEqual((await request(drivePath)).body.data, [{ id: '54321', fields: drive, exports }]);
  assert.equal((await request(`${leadPath}?rooftop=South%20Morang%20Kia`)).status, 404);
  user.site = 'South Morang Kia';
  assert.equal((await request(leadPath)).status, 404);
  assert.equal((await request(drivePath)).status, 404);
});

const csvCell = value => '"' + value.replaceAll('"', '""') + '"';
const uploadPath = '/integrations/virtualyard/csv';

test('Virtual Yard CSV preview accepts exactly 4 MB and rejects a larger request', async t => {
  const { request } = await api(t);
  const csv = Buffer.from('Id,Details,Lead,Tags,Status\n' +
    '489667,Test Buyer Type Test Drive Location BYD South Morang BYD Seal,,,Confirmed 2026/11/28 09:00 AM\n');
  const limit = 4 * 1024 * 1024;
  const preview = body => request(`${uploadPath}?file=test-drives.csv`, { method: 'POST', headers: { 'content-type': 'text/csv' }, body });
  const full = Buffer.concat([csv, Buffer.alloc(limit - csv.length, 10)]);
  const atLimit = await preview(full);
  assert.equal(atLimit.status, 200, atLimit.body.error);
  assert.equal(atLimit.body.data.ready, 1);
  assert.equal((await preview(Buffer.concat([full, Buffer.from('\n')]))).status, 413);
});

test('Virtual Yard CSV upload inserts and updates by source ID, preserves staff edits and rejects repeat writes', async t => {
  const { request, records, user } = await api(t);
  const { documentId } = require('../lib/virtualyard-csv-import');
  const preview = (file, text) => request(`${uploadPath}?file=${encodeURIComponent(file)}`, {
    method: 'POST', headers: { 'content-type': 'text/csv' }, body: text,
  });
  const apply = id => request(`${uploadPath}/${encodeURIComponent(id)}/apply`, { method: 'POST', body: '{}' });
  const drive = (name, status, lead = 'Lead reference\nwith "quotes"') => [
    '489667', `${name} Email buyer@example.test Phone 0412345678 Type Test Drive Location BYD South Morang 2026 BYD SEAL Stock# 123`,
    lead, '', status,
  ].map(csvCell).join(',');
  const driveHeader = '\n\n\uFEFFId,Details,Lead,Tags,Status\r\n';
  const first = drive('Test Buyer', 'Confirmed 2026/11/28 09:00 AM');
  let saved = await preview('test-drives-2026-11-28-150000.csv', driveHeader + first + '\r\n' + first);
  assert.equal(saved.status, 200, saved.body.error);
  assert.equal(saved.body.data.ready, 1);
  assert.equal(saved.body.data.duplicates, 1);
  assert.equal(records.appointments?.length || 0, 0);
  const firstJob = saved.body.data.id;
  saved = await apply(firstJob);
  assert.equal(saved.status, 200, saved.body.error);
  assert.deepEqual(saved.body.data.result, { inserted: 1, updated: 0, unchanged: 0, skipped: 0 });
  assert.deepEqual((await apply(firstJob)).body, saved.body);
  const appointment = records.appointments[0];
  assert.equal(appointment.when, '2026-11-27T22:00:00.000Z');
  assert.equal(String(appointment._id), String(documentId('test_drive', '489667')));

  saved = await preview('test-drives-2026-11-28-151000.csv', driveHeader + drive('Test Buyer', 'Finished 2026/11/28 10:00 AM'));
  assert.equal(saved.body.data.existing, 1);
  assert.deepEqual((await apply(saved.body.data.id)).body.data.result, { inserted: 0, updated: 1, unchanged: 0, skipped: 0 });
  assert.equal(appointment.status, 'Completed');
  assert.equal(appointment.when, '2026-11-27T23:00:00.000Z');
  const source = await request(`/appointments/${appointment._id}/virtualyard-source`);
  assert.equal(source.body.data[0].fields.Lead, 'Lead reference\nwith "quotes"');
  assert.equal(source.body.data[0].fields.Status, 'Finished 2026/11/28 10:00 AM');

  saved = await preview('test-drives-2026-11-28-150000.csv', driveHeader + first);
  assert.equal((await apply(saved.body.data.id)).body.data.result.unchanged, 1, 'An older export cannot revert the latest booking');
  assert.equal(records.appointments.length, 1);

  const lead = (name, site, price, stage = 'New') => [
    `${name} Enquiry Type: Test Drive Location: ${site}... 4462263 Source Your website Page Assigned To Not Assigned Date 2026-11-28 13:38:04 Stage ${stage} Last Contact 12 minutes`,
    `2026 BYD ATTO 3 Yard: ${site} Stock# ABC Price ${price}`, 'Form A', 'Online', 'BOOKING',
  ].map(csvCell).join(',');
  const leadHeader = 'Prospect,Vehicle,Forms,Tags,Status\r\n';
  saved = await preview('leads-2026-11-28-151000.csv', leadHeader + lead('Customer A', 'BYD South Morang', '$47,590'));
  assert.equal((await apply(saved.body.data.id)).body.data.result.inserted, 1);
  const existing = records.leads.find(item => item.source === 'Virtual Yard');
  Object.assign(existing, { customer_name: 'Staff edited name', owner_name: 'Assigned Manager', booran_edited_fields: ['customer_name'] });
  saved = await preview('leads-2026-11-28-152000.csv', leadHeader + lead('Corrected Name', 'BYD South Morang', '$46,000', 'Complete'));
  assert.equal((await apply(saved.body.data.id)).body.data.result.updated, 1);
  assert.equal(existing.customer_name, 'Staff edited name');
  assert.equal(existing.owner_name, 'Assigned Manager');
  assert.equal(existing.status, 'completed');
  assert.equal(existing.external.virtualyard.price, '$46,000');
  assert.equal(records.leads.filter(item => item.source === 'Virtual Yard').length, 1);
  saved = await preview('leads-2026-11-28-153000.csv', leadHeader + lead('Wrong Site', 'BYD Waverley', '$46,000'));
  assert.equal(saved.body.data.ready, 0);
  assert.equal(saved.body.data.issues, 1);
  saved = await preview('leads-2026-11-28-153000.csv', leadHeader +
    lead('Corrected Name', 'BYD South Morang', '$46,000') + '\r\n' + lead('Wrong Site', 'BYD Waverley', '$46,000'));
  assert.equal(saved.body.data.ready, 0, 'A conflicting out-of-site version blocks the ID');
  assert.equal(saved.body.data.issues, 2);
  user.site = 'South Morang Kia';
  assert.equal((await preview('test-drives.csv', driveHeader + first)).status, 403);
  assert.equal((await apply(firstJob)).status, 403);
});

function fixtureDb(records) {
  const set = (document, key, value) => {
    const path = key.split('.');
    let node = document;
    for (const piece of path.slice(0, -1)) node = node[piece] ||= {};
    node[path.at(-1)] = value;
  };
  return { client: { withSession: async fn => fn({ withTransaction: async fn => fn() }) }, collection(name) {
    const rows = records[name] ||= [];
    return {
      find(query) {
        let result = rows.filter((row) => matches(row, query));
        const cursor = {
          sort(fields) { result.sort((a, b) => { for (const [field, direction] of Object.entries(fields)) { const av = read(a, field), bv = read(b, field); if (av < bv) return -direction; if (av > bv) return direction; } return 0; }); return cursor; },
          skip(n) { result = result.slice(n); return cursor; }, limit(n) { result = result.slice(0, n); return cursor; }, async toArray() { return result; },
        };
        return cursor;
      },
      async findOne(query) { return rows.find((row) => matches(row, query)) || null; },
      aggregate: pipeline => ({ toArray: async () => aggregateRows(rows, pipeline, records) }),
      async countDocuments(query) { return rows.filter((row) => matches(row, query)).length; },
      async insertOne(document) {
        document._id ||= new ObjectId();
        if (rows.some(row => equal(row._id, document._id) || (name === 'users' && row.email === document.email))) {
          throw Object.assign(new Error('Duplicate key'), { code: 11000 });
        }
        rows.push(document);
        return { insertedId: document._id };
      },
      async deleteOne(query) { const i = rows.findIndex((row) => matches(row, query)); if (i >= 0) rows.splice(i, 1); },
      async deleteMany(query) { for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i], query)) rows.splice(i, 1); },
      async updateOne(query, update, options = {}) {
        const row = rows.find(item => matches(item, query));
        if (!row) {
          const inserted = options.upsert ? await this.findOneAndUpdate(query, update, { upsert: true, returnDocument: 'after' }) : null;
          return { matchedCount: 0, ...(inserted ? { upsertedId: inserted._id } : {}) };
        }
        for (const [key, value] of Object.entries(update.$set || {})) set(row, key, value);
        for (const key of Object.keys(update.$unset || {})) delete row[key];
        return { matchedCount: 1 };
      },
      async updateMany(query, update) {
        const matchesQuery = rows.filter(row => matches(row, query));
        for (const row of matchesQuery) {
          for (const [key, value] of Object.entries(update.$set || {})) {
            const [field, child] = key.split('.');
            if (child) (row[field] ||= {})[child] = value;
            else row[field] = value;
          }
          for (const [key, value] of Object.entries(update.$addToSet || {})) row[key] = [...new Set([...(row[key] || []), ...(value.$each || [value])])];
          for (const [key, value] of Object.entries(update.$push || {})) (row[key] ||= []).push(value);
          for (const key of Object.keys(update.$unset || {})) delete row[key];
        }
        return { matchedCount: matchesQuery.length, modifiedCount: matchesQuery.length };
      },
      async bulkWrite(operations) {
        let upsertedCount = 0;
        for (const { updateOne: { filter, update, upsert } } of operations) {
          let row = rows.find(candidate => matches(candidate, filter));
          if (!row) {
            if (!upsert) continue;
            row = { _id: new ObjectId(), ...filter, ...update.$setOnInsert }; rows.push(row); upsertedCount++;
          }
          if (Array.isArray(update)) { Object.assign(row, aggregateRows([row], update, records)[0]); continue; }
          for (const [key, value] of Object.entries(update.$set || {})) set(row, key, value);
          for (const [key, value] of Object.entries(update.$addToSet || {})) set(row, key, [...new Set([...(read(row, key) || []), ...(value.$each || [value])])]);
        }
        return { upsertedCount };
      },
      async findOneAndUpdate(query, update, options = {}) {
        let row = rows.find((item) => matches(item, query));
        if (!row && options.upsert) {
          const equalityFields = value => Object.assign({}, ...Object.entries(value).flatMap(([field, expected]) => field === '$and' ? expected.map(equalityFields) :
            !field.startsWith('$') && (expected === null || typeof expected !== 'object' || expected instanceof ObjectId || expected instanceof Date) ? [{ [field]: expected }] : []));
          row = { ...equalityFields(query), ...update.$setOnInsert }; rows.push(row);
        }
        if (!row) return null;
        for (const [key, value] of Object.entries(update.$set || {})) {
          const [field, child] = key.split('.');
          if (child) (row[field] ||= {})[child] = value;
          else row[field] = value;
        }
        for (const [key, value] of Object.entries(update.$addToSet || {})) row[key] = [...new Set([...(row[key] || []), ...(value.$each || [value])])];
        for (const key of Object.keys(update.$unset || {})) delete row[key];
        for (const [key, value] of Object.entries(update.$inc || {})) set(row, key, (read(row, key) || 0) + value);
        for (const [key, value] of Object.entries(update.$push || {})) (row[key] ||= []).push(value);
        for (const [key, value] of Object.entries(update.$max || {})) if (row[key] == null || row[key] < value) row[key] = value;
        return { ...row };
      },
    };
  } };
}
async function api(t, services = {}) {
  const user = { _id: new ObjectId(), email: 'southmorang@booran.com', name: 'South Morang Manager', role: 'manager', site: 'South Morang', active: true, passwordHash: await hashPassword('123456') };
  const token = 'a'.repeat(64);
  const records = {
    users: [user], sessions: [{ _id: createHash('sha256').update(token).digest('hex'), userId: user._id, expiresAt: new Date(Date.now() + 3600000) }],
    leads: [
      { _id: new ObjectId(), customer_name: 'Alice', dealership_name: 'BYD South Morang', status: 'new_lead', vehicle_make: 'BYD', vehicle_model: 'Seal', owner_name: 'Alex' },
      { _id: new ObjectId(), customer_name: 'Bob', dealership_name: 'South Morang Kia', status: 'sold', owner_name: 'Sam' },
      { _id: new ObjectId(), customer_name: 'Carol', dealership_name: 'Booran Cheltenham', status: 'new_lead' },
    ],
    vehicles: [
      { _id: new ObjectId(), stockNumber: 'S1', rooftopName: 'BYD South Morang', status: 'In Stock', category: 'Used', agingBucket: '90+', daysInStock: 100 },
      { _id: new ObjectId(), stockNumber: 'S2', rooftopName: 'South Morang Kia', status: 'Sold', category: 'New', agingBucket: '0-30', daysInStock: 2 },
      { _id: new ObjectId(), stockNumber: 'C1', rooftopName: 'Booran Cheltenham', status: 'In Stock', category: 'Used', daysInStock: 120 },
    ],
    actionitems: [{ _id: new ObjectId(), rooftopName: 'South Morang Kia', status: 'open' }],
  };
  const hooks = {};
  const app = createApp({ historySources: {}, ...services, sms: { ...require('../lib/mobilemessage'), ...services.sms, lookupMessage: services.sms?.lookupMessage || (async () => null), listInbound: services.sms?.listInbound || (async () => ({ results: [], total: 0 })) }, database: async (key) => {
    const db = fixtureDb(records);
    return { client: { withSession: async callback => callback({ withTransaction: async operation => operation() }) }, command: async () => hooks.ping ? hooks.ping(key) : { ok: 1 }, collection(name) {
      const collection = db.collection(name);
      return { ...collection, async findOne(query) {
        if (hooks.beforeRead) await hooks.beforeRead(name, query);
        return collection.findOne(query);
      }, aggregate(pipeline) {
        return { toArray: async () => {
          if (hooks.beforeRead) await hooks.beforeRead(name, pipeline[0]?.$match);
          return collection.aggregate(pipeline).toArray();
        } };
      } };
    } };
  } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  async function request(path, options = {}) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, { ...options, headers: { cookie: `booran_session=${token}`, 'content-type': 'application/json', ...options.headers } });
    return { status: response.status, body: await response.json(), headers: response.headers };
  }
  return { request, records, user, token, hooks, app, baseUrl: `http://127.0.0.1:${server.address().port}/api` };
}

test('background SMS replies notify owner and managers without opening a customer, with independent reads and current ownership scope', async t => {
  let events = [];
  const { request, records, user, app } = await api(t, { sms: { configured: () => true, listInbound: async () => ({ results: events, total: events.length }) } });
  const lead = records.leads[0]; lead.owner_id = String(user._id); user.role = 'sales_consultant';
  records.customer_messages = [{ _id: 'attempt', lead_id: String(lead._id), dealership_name: lead.dealership_name, phone: '+61412345678', provider_message_id: 'sent-id', created_at: '2026-11-11T00:00:00Z', status: 'sent' }];
  const reply = { message_id: 'reply', from: '0412345678', message: 'Yes, thank you', type: 'inbound', received_at: '2026-11-12 01:00:00', original_message_id: 'sent-id' };
  events = [reply, { ...reply, message_id: 'other-app', original_message_id: 'foreign' }, { ...reply, message_id: 'opt-out', type: 'unsubscribe', message: 'STOP' }];
  assert.equal((await app.locals.checkSmsReplies()).imported, 2);
  let feed = (await request('/notifications')).body;
  assert.equal(feed.data.unreadCount, 1); assert.equal(feed.data.items[0].customer, 'Alice');
  assert.equal(feed.data.items[0].body, 'Yes, thank you');
  const id = feed.data.items[0].id;
  await app.locals.checkSmsReplies(); assert.equal(records.customer_messages.length, 3); assert.equal(lead.diary_entries.length, 2);
  assert.equal((await request(`/notifications/${id}/read`, { method: 'PATCH', body: '{}' })).status, 200);
  assert.equal((await request(`/notifications/${id}/read`, { method: 'PATCH', body: '{}' })).status, 200);
  assert.equal((await request('/notifications')).body.data.unreadCount, 0);
  assert.equal((await request('/notifications?unread=false')).body.data.items[0].read, true);
  const manager = { ...user, _id: new ObjectId(), role: 'manager' }; records.users.push(manager); records.sessions[0].userId = manager._id;
  assert.equal((await request('/notifications')).body.data.unreadCount, 1, 'another account has its own unread status');
  records.sessions[0].userId = user._id; lead.owner_id = String(new ObjectId());
  assert.equal((await request('/notifications?unread=false')).body.data.items.length, 0);
  assert.equal((await request(`/notifications/${id}/read`, { method: 'PATCH', body: '{}' })).status, 404);
  user.role = 'contractor'; assert.equal((await request('/notifications')).status, 403);
});

test('notification pagination, rooftop filtering and mark-all-read affect only the current account and authorised customers', async t => {
  const { request, records, user } = await api(t);
  const make = (i, lead) => ({ _id: 'inbound:' + String(i).padStart(64, '0'), lead_id: String(lead._id), dealership_name: lead.dealership_name, direction: 'inbound', event_type: 'inbound', body: 'Reply ' + i, created_at: '2026-11-12T01:00:00Z' });
  records.customer_messages = Array.from({ length: 25 }, (_, i) => make(i, records.leads[0]));
  records.customer_messages.push(make(25, records.leads[1]), make(26, records.leads[2]));
  const managerNote = (i, lead) => ({ _id: String(i).padStart(64, '0'), lead_id: String(lead._id), dealership: lead.dealership_name, owner_id: String(user._id), kind: 'manager_note' });
  records.sales_alerts = [...Array.from({ length: 12 }, (_, i) => managerNote(i, records.leads[0])), managerNote(12, records.leads[1]), managerNote(13, records.leads[2])];
  records.sales_alerts[0].read_by = ['other-account'];
  records.sales_alerts.push({ ...managerNote(14, records.leads[0]), kind: 'service_trade_opportunity' }, { ...managerNote(15, records.leads[0]), kind: 'high_buyer' });
  let result = await request('/notifications'); assert.equal(result.body.data.unreadCount, 26); assert.equal(result.body.data.items.length, 20);
  assert.equal((await request('/notifications?page=2')).body.data.items.length, 6);
  assert.equal((await request('/notifications?rooftop=South%20Morang%20Kia')).body.data.unreadCount, 1);
  await request('/notifications/read-all?rooftop=BYD%20South%20Morang', { method: 'POST', body: '{}' });
  assert.deepEqual(records.sales_alerts[0].read_by, ['other-account'], 'the SMS-only control leaves manager notes unread');
  assert.equal((await request('/notifications')).body.data.unreadCount, 1);
  assert.ok(records.customer_messages.slice(0, 25).every(row => row.notification_read_by.includes(String(user._id))));
  assert.equal(records.customer_messages[25].notification_read_by, undefined); assert.equal(records.customer_messages[26].notification_read_by, undefined);
  const marked = await request('/notifications/read-all?rooftop=BYD%20South%20Morang', { method: 'POST', body: '{"includeAlerts":true}' });
  assert.equal(marked.status, 200, marked.body.error);
  assert.ok(records.sales_alerts.slice(0, 12).every(row => row.read_by.includes(String(user._id))));
  assert.deepEqual(records.sales_alerts[0].read_by, ['other-account', String(user._id)]);
  assert.equal(records.sales_alerts[12].read_by, undefined);
  assert.equal(records.sales_alerts[13].read_by, undefined);
  assert.deepEqual(records.sales_alerts[14].read_by, [String(user._id)]);
  assert.equal(records.sales_alerts[15].read_by, undefined, 'alerts outside this notification centre keep their read state');
  assert.equal((await request('/lead-alerts?kind=manager_note&unread=true')).body.pagination.total, 1);
  assert.equal((await request('/notifications/inbound:bad/read', { method: 'PATCH', body: '{}' })).status, 404);
});

test('background inbox resumes partial pages and retries outages without losing replies or duplicating merged customer history', async () => {
  const { pollInbound } = require('../lib/inbound-messages');
  const primary = { _id: new ObjectId(), customer_name: 'Primary', dealership_name: 'South Morang Hyundai' };
  const secondary = { _id: new ObjectId(), merged_into: String(primary._id), dealership_name: primary.dealership_name };
  const records = { leads: [primary, secondary], customer_messages: [{ _id: 'attempt', lead_id: String(secondary._id), dealership_name: primary.dealership_name, phone: '+61412345678', provider_message_id: 'out', created_at: '2026-11-10T00:00:00Z' }] };
  const db = fixtureDb(records), calls = []; let failure = false, callbacks = 0;
  const events = [0, 1, 2].map(i => ({ message_id: 'reply-' + i, original_message_id: 'out', from: '0412345678', message: 'Reply ' + i, type: 'inbound', received_at: '2026-11-12 01:00:00' }));
  const sms = { configured: () => true, listInbound: async options => { calls.push(options); if (failure) throw new Error('outage'); return { results: events.slice(options.offset, options.offset + 1), total: events.length }; } };
  const input = { db, sms, now: new Date('2026-11-13T01:00:00Z'), maxPages: 1, onInbound: async () => { callbacks++; } };
  assert.equal((await pollInbound(input)).complete, false); assert.equal(records.integration_sync[0].offset, 1);
  failure = true; await assert.rejects(pollInbound(input)); assert.equal(records.integration_sync[0].offset, 1);
  failure = false; await pollInbound(input); assert.equal(records.integration_sync[0].offset, 2);
  assert.equal((await pollInbound(input)).complete, true); assert.equal(records.integration_sync[0].offset, 0);
  assert.equal(records.integration_sync[0].from, '2026-11-12'); assert.equal(records.integration_sync[0].error, null);
  await pollInbound({ ...input, maxPages: 5 }); assert.equal(callbacks, 3);
  const replies = records.customer_messages.filter(row => row.direction === 'inbound'); assert.equal(replies.length, 3);
  assert.ok(replies.every(row => row.lead_id === String(primary._id))); assert.equal(primary.diary_entries.length, 3);
  assert.deepEqual(calls.slice(0, 4).map(call => call.offset), [0, 1, 1, 2]);
});

test('workday date selection includes historical closed-customer activity and preserves dealership scope', async t => {
  const { request, records } = await api(t);
  const { dayKey } = require('../lib/followup-policy');
  const at = new Date(Date.now() - 3 * 86400000).toISOString(), date = dayKey(at);
  const person = { _id: new ObjectId(), name: 'Workday salesperson', active: true, role: 'sales_consultant', site: 'BYD South Morang' };
  records.users.push(person);
  const lead = { _id: new ObjectId(), dealership_name: person.site, owner_id: String(person._id), status: 'lost',
    customer_name: 'Historical customer', diary_entries: [{ author: person.name, author_id: String(person._id), date: at, note: 'Historical note' }] };
  records.leads.push(lead);
  records.message_media = [{ _id: new ObjectId(), dealership_name: person.site, lead_id: String(lead._id), user_id: String(person._id), author: person.name,
    content_type: 'video/mp4', status: 'ready', created_at: at }];
  const path = `/daily-oversight?rooftop=BYD%20South%20Morang&queuePage=1&date=${date}`;
  const result = await request(path); assert.equal(result.status, 200, result.body.error);
  assert.equal(result.body.data.workday.date, date);
  assert.equal(result.body.data.workday.members.find(row => row.id === String(person._id)).customersUpdated, 1);
  assert.equal(result.body.data.workday.totals.videosAdded, 1);
  const outside = await request(path.replace('BYD%20South%20Morang', 'South%20Morang%20Hyundai'));
  assert.equal(outside.body.data.workday.totals.customersUpdated, 0);
  assert.equal((await request(path.replace(date, '2026-02-30'))).status, 400);
});

test('daily oversight carries work forward and requires managers to resolve a loss request', async t => {
  const { request, records } = await api(t);
  const site = 'BYD South Morang';
  const consultant = { _id: new ObjectId(), name: 'Consultant', email: 'consultant@example.com', role: 'sales_consultant', active: true, site };
  const consultantToken = 'b'.repeat(64);
  const headers = { authorization: `Bearer ${consultantToken}` };
  records.users.push(consultant);
  records.sessions.push({ _id: createHash('sha256').update(consultantToken).digest('hex'), userId: consultant._id, expiresAt: new Date(Date.now() + 60000) });
  const post = (path, body, options = {}) => request(path, { method: 'POST', body: JSON.stringify(body), ...options });
  const created = await post('/prospects', { dealership: site, quick_walk_in: true, notes: 'Red hat' });
  assert.equal(created.status, 201);
  const id = created.body.data._id;
  assert.equal(created.body.data.owner_id, null);
  assert.equal(created.body.data.diary_entries[0].note, 'Red hat');
  const dashboard = '/daily-oversight?rooftop=BYD%20South%20Morang';
  assert.ok((await request(dashboard)).body.data.unassigned.some(lead => lead._id === id));
  assert.equal((await request(`/leads/${id}/assignment`, { method: 'PATCH', body: JSON.stringify({ assigneeId: String(consultant._id), expectedOwnerId: null }) })).status, 200);
  const record = records.leads.find(lead => String(lead._id) === id);
  const yesterday = new Date(Date.now() - 86400000).toISOString();
  Object.assign(record, { created_at: yesterday, assigned_at: new Date(yesterday), last_activity_at: yesterday });
  records.sales_tasks = [{ _id: new ObjectId(), dealership: site, lead_id: id, assignee_id: String(consultant._id), status: 'open', due_at: yesterday }];
  const myDay = (await request(dashboard, { headers })).body.data;
  assert.equal(myDay.members.length, 1);
  assert.equal(myDay.summary.overdueProspects, 1);
  assert.equal(myDay.summary.carryOvers, 1);
  assert.equal(myDay.members[0].expected, 1, 'active carry-over prospects remain in the video denominator');
  assert.deepEqual(myDay.unassigned, []);
  const leadPath = `/leads/${id}`;
  assert.equal((await post(`${leadPath}/next-action`, { title: 'Call', note: 'Called', dueAt: new Date(Date.now() - 3600000).toISOString() }, { headers })).status, 400);
  assert.equal((await post(`${leadPath}/next-action`, { title: 'Call', note: 'Called', dueAt: new Date(Date.now() + 3600000).toISOString() }, { headers })).status, 200);
  assert.equal((await request(dashboard)).body.data.members[0].leads[0].actioned, true);
  assert.equal((await post(`${leadPath}/loss-request`, { reason: ' ' }, { headers })).status, 400);
  const loss = (await post(`${leadPath}/loss-request`, { reason: 'Customer declined' }, { headers })).body.data;
  assert.equal(loss.status, 'following_up');
  assert.equal((await request(dashboard)).body.data.losses[0]._id, id);
  const decision = { action: 'approve', reviewId: loss.loss_review.id };
  assert.equal((await post(`${leadPath}/loss-review`, decision, { headers })).status, 403);
  assert.equal((await post(`${leadPath}/loss-review`, decision)).body.data.status, 'lost');
  assert.equal((await post(`${leadPath}/loss-review`, decision)).status, 409);
  assert.equal((await request(dashboard)).body.data.losses.length, 0);
  assert.ok(records.sales_tasks.every(task => task.status === 'completed'));
});

test('daily oversight credits pasted Booran video links and still-scheduled next actions', async t => {
  const { request, records, user } = await api(t);
  const { shareUrl } = require('../lib/customer-messages');
  const [linked, scheduled, expired] = records.leads;
  const now = new Date();
  const previousDay = new Date(+now - 36 * 3600000).toISOString();
  for (const lead of [linked, scheduled, expired]) Object.assign(lead, {
    owner_id: String(user._id), owner_name: user.name, dealership_name: linked.dealership_name,
    status: 'following_up', created_at: previousDay, last_activity_at: previousDay,
  });
  scheduled.next_action = { title: 'Call', recorded_at: previousDay, due_at: new Date(+now + 3600000).toISOString() };
  expired.next_action = { ...scheduled.next_action, due_at: previousDay };
  const video = {
    _id: new ObjectId(), lead_id: String(linked._id), dealership_name: linked.dealership_name,
    share_token: 'b'.repeat(64), status: 'ready', content_type: 'video/mp4',
    created_at: previousDay, name: 'walkaround.mp4', views: 3,
  };
  records.message_media = [video];
  records.customer_messages = [linked, expired].map(lead => ({
    _id: new ObjectId(), lead_id: String(lead._id), dealership_name: lead.dealership_name,
    status: 'sent', body: `Watch the video: (${shareUrl(video)}).`, created_at: now.toISOString(),
  }));
  const response = await request('/daily-oversight?rooftop=BYD%20South%20Morang');
  assert.equal(response.status, 200);
  const [person] = response.body.data.members;
  const rows = new Map(person.leads.map(lead => [lead._id, lead]));
  assert.equal(rows.get(String(linked._id)).videoSent, true);
  assert.equal(rows.get(String(linked._id)).actioned, true);
  assert.equal(rows.get(String(linked._id)).videos[0].views, 3);
  assert.equal(rows.get(String(scheduled._id)).actioned, true);
  assert.equal(rows.get(String(scheduled._id)).overdue, false, 'future follow-ups are not overdue');
  assert.equal(rows.get(String(expired._id)).actioned, false, 'another lead’s link and an expired action do not count');
  assert.equal(person.nextActions, 1);
});

test('external intake keeps the same lead after the phone is revealed and preserves staff edits', async t => {
  const { request } = await api(t);
  const source = '/lead-ingestion/connex';
  const send = data => request(source, { method: 'POST', body: JSON.stringify(data) });
  const payload = { externalId: 'connex-123', dealership: 'BYD South Morang', name: 'Provider name', vehicle: 'Tucson' };
  const first = await send(payload);
  assert.equal(first.status, 200);
  assert.equal(first.body.data.owner_id, null);
  const id = first.body.data._id;
  assert.equal((await request(`/leads/${id}`, { method: 'PATCH', body: JSON.stringify({ customer_name: 'Verified name' }) })).status, 200);
  const revealed = await send({ ...payload, phone: '0412 345 678', opportunityStatus: 'Sales Qualified' });
  assert.equal(revealed.body.data._id, id);
  assert.equal(revealed.body.data.name, 'Verified name');
  assert.equal(revealed.body.data.phone, '+61412345678');
  const replay = await send(payload);
  assert.equal(replay.body.data.external.details_revealed, true);
  assert.equal(replay.body.data.external.opportunity_status, 'Sales Qualified');
  assert.equal((await send({ ...payload, dealership: 'Booran Cheltenham' })).status, 403);
});

test('recorded videos remain private during branding and count each viewer event once per session', async t => {
  const settings = { VIDEO_BRANDING_JSON: JSON.stringify({ 'South Morang Hyundai': { name: 'South Morang Hyundai', phone: '03 5550 0100', email: 'sales@example.test' } }) };
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const storage = { ...require('../lib/media-storage'), prepare: async () => ({ chunk_size: 100 }), complete: async () => {} };
  const { request, records, baseUrl } = await api(t, { storage });
  const lead = records.leads[0];
  lead.dealership_name = 'South Morang Hyundai';
  const path = `/leads/${lead._id}/media`;
  for (const duration_ms of [0, -1, 180001, '30000']) {
    assert.equal((await request(path, { method: 'POST', body: JSON.stringify({ recorded: true, name: 'walkaround.mp4', content_type: 'video/mp4', size: 100, duration_ms }) })).status, 400);
  }
  const prepared = await request(path, { method: 'POST', body: JSON.stringify({ recorded: true, name: 'walkaround.mp4', content_type: 'video/mp4', size: 100, duration_ms: 30000 }) });
  assert.equal(prepared.status, 201);
  const media = records.message_media[0];
  assert.equal(media.recorded, true);
  assert.equal(media.recording_duration_ms, 30000);
  const url = `${baseUrl}/media/${media.share_token}`;
  const completed = await request(`${path}/${media._id}/complete`, { method: 'POST', body: '{}' });
  assert.equal(completed.body.data.status, 'processing');
  assert.equal(completed.body.data.url, '');
  assert.equal((await fetch(url)).status, 404);
  assert.equal((await request(path)).body.data.length, 0);
  assert.equal((await request(`${path}?includeProcessing=true`)).body.data.length, 1);
  // Exercise the recipient endpoints after the worker publishes the recording.
  media.status = 'ready';
  assert.equal((await fetch(url)).status, 200);
  const event = (type) => fetch(`${url}/events`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: type, session: '5bc002f4-382e-4a72-9368-713b6f88455b' }) });
  for (const type of ['view', 'view', 'review']) assert.equal((await event(type)).status, 200);
  const item = (await request(path)).body.data[0];
  assert.equal(item.views, 1);
  assert.equal(item.reviews, 1);
});
test('staff administration requires a super admin and applies saved site access to existing sessions', async (t) => {
  const { request, records, user } = await api(t);
  records.rooftops = [{ name: 'South Morang Kia' }, { name: 'Booran Cheltenham' }];
  const endpoint = '/admin/staff';
  const create = data => request(endpoint, { method: 'POST', body: JSON.stringify(data) });
  const input = {
    name: 'Staff fixture', email: 'Staff@Example.com', password: 'staff-fixture-password',
    role: 'sales_manager', site: 'south morang kia', allowedSites: ['South Morang Kia'],
  };

  assert.equal((await request(endpoint, { headers: { cookie: '' } })).status, 401);
  assert.equal((await request(endpoint)).status, 403);
  assert.equal((await create(input)).status, 403);
  user.role = 'super_admin';
  assert.equal((await create({ ...input, role: 'super_admin' })).status, 400);
  assert.equal((await create({ ...input, allowedSites: ['*'] })).status, 400);
  assert.equal((await create({ ...input, allowedSites: ['Booran Cheltenham'] })).status, 400);
  assert.equal((await create({ ...input, password: 'short' })).status, 400);
  const created = await create(input);
  assert.equal(created.status, 201);
  const account = created.body.data;
  assert.equal(account.email, 'staff@example.com');
  assert.deepEqual(account.allowedSites, ['South Morang Kia']);
  assert.equal(account.passwordHash, undefined);
  assert.equal((await create(input)).status, 409);
  const directory = (await request(endpoint)).body.data;
  assert.deepEqual(directory.accounts, [account]);
  assert.ok(directory.sites.includes('Booran Cheltenham'));

  const login = await request('/auth/login', {
    method: 'POST', headers: { cookie: '' },
    body: JSON.stringify({ email: account.email, password: input.password }),
  });
  assert.equal(login.status, 200);
  const headers = { cookie: login.headers.get('set-cookie').split(';')[0] };
  assert.deepEqual((await request('/leads', { headers })).body.data.map(lead => lead.name), ['Bob']);
  const update = id => request(`${endpoint}/${id}`, {
    method: 'PATCH', body: JSON.stringify({ role: 'manager', site: 'Booran Cheltenham', allowedSites: ['Booran Cheltenham'] }),
  });
  assert.equal((await update(user._id)).status, 404);
  assert.equal((await update(account.id)).status, 200);
  assert.deepEqual((await request('/leads', { headers })).body.data.map(lead => lead.name), ['Carol']);
});

test('six-digit staff setup requires a current private link and grants access only after activation', async t => {
  const { request, records, user } = await api(t);
  user.role = 'super_admin';
  const site = 'BYD South Morang';
  records.rooftops = [{ name: site }];
  const setupCode = '123456';
  const password = 'unique-staff-password';
  const input = { name: 'Finance fixture', email: 'finance@example.test', role: 'finance', site, allowedSites: [site] };
  const post = (path, body, headers) => request(path, { method: 'POST', body: JSON.stringify(body), headers });
  const signedOut = { cookie: '' };
  assert.equal((await post('/admin/staff', { ...input, password: setupCode })).status, 400);
  const created = await post('/admin/staff', { ...input, setupCode });
  assert.equal(created.status, 201);
  const { activationToken, id, active } = created.body.data;
  assert.equal(active, false);
  assert.match(activationToken, /^[a-f0-9]{64}$/);
  assert.equal(records.users[1].passwordHash, undefined);
  assert.notEqual(records.users[1].activation.codeHash, setupCode);
  const directory = (await request('/admin/staff')).body.data;
  for (const role of ['admin', 'finance', 'aftermarket', 'fleet']) assert.ok(directory.roles.includes(role));
  assert.ok(directory.accounts[0].activationExpiresAt);
  assert.equal(directory.accounts[0].activationToken, undefined);
  assert.equal((await post('/auth/login', { email: input.email, password: setupCode }, signedOut)).status, 401);
  assert.equal((await post('/auth/activate', { token: activationToken, code: '000000', password }, signedOut)).status, 400);
  assert.equal(records.users[1].activation.attempts, 1);
  assert.equal((await post('/auth/activate', { token: activationToken, code: setupCode, password: setupCode }, signedOut)).status, 400);
  const renewed = await post(`/admin/staff/${id}/activation`, { setupCode });
  assert.equal(renewed.status, 200);
  const activate = token => post('/auth/activate', { token, code: setupCode, password }, signedOut);
  assert.equal((await activate(activationToken)).status, 400);
  const results = await Promise.all([activate(renewed.body.data.activationToken), activate(renewed.body.data.activationToken)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 400]);
  assert.equal(records.users[1].activation, undefined);
  const login = await post('/auth/login', { email: input.email, password }, signedOut);
  assert.equal(login.status, 200);
  assert.equal(login.body.data.user.role, 'finance');
  assert.equal(login.body.data.user.viewCost, true);
  assert.equal((await post(`/admin/staff/${id}/activation`, { setupCode })).status, 404);
});

test('DealerSocket DMS uses stored references, scopes sales access and never resubmits an unconfirmed deal', async t => {
  const calls = [];
  let complete;
  let called;
  const started = new Promise(resolve => { called = resolve; });
  const { request, records, user } = await api(t, {
    dealerSocketDms: { configured: () => true, run(action, target) {
      calls.push({ action, site: target.site, event: target.event, entity: target.entity });
      if (action === 'check') return Promise.resolve({ status: 'posted', dmsNumber: 'FIXTURE-99' });
      return new Promise(resolve => { complete = resolve; called(); });
    } },
  });
  const [lead, localLead, outsideLead] = records.leads;
  lead.source = 'DealerSocket';
  lead.deal_id = 'DEALERSOCKET-700-11';
  lead.sms_campaign = { site_id: '700', contact_id: '22' };
  outsideLead.source = 'DealerSocket';
  outsideLead.deal_id = 'DEALERSOCKET-701-30';
  const endpoint = row => `/leads/${row._id}/dealersocket-dms`;
  const post = (resource, body = {}) => request(resource, { method: 'POST', body: JSON.stringify(body) });
  assert.equal((await request(endpoint(lead))).body.data.status, 'ready');
  assert.equal((await post(endpoint(lead))).status, 400);
  assert.equal((await post(endpoint(localLead), { confirm: true })).status, 400);
  assert.equal((await post(endpoint(outsideLead), { confirm: true })).status, 404);
  user.role = 'sales_consultant';
  assert.equal((await post(endpoint(lead), { confirm: true })).status, 404);
  lead.owner_id = String(user._id);

  const first = post(endpoint(lead), { confirm: true, site: 999, event: 888, entity: 777 });
  await started;
  try {
    assert.equal((await post(endpoint(lead), { confirm: true })).body.data.status, 'submitting');
    assert.equal((await post(endpoint(lead) + '/check')).body.data.status, 'submitting');
  } finally {
    complete({ status: 'unconfirmed', message: 'Please check the deal.' });
  }
  assert.equal((await first).body.data.status, 'unconfirmed');
  assert.equal((await post(endpoint(lead), { confirm: true })).body.data.status, 'unconfirmed');
  assert.equal((await post(endpoint(lead) + '/check')).body.data.dmsNumber, 'FIXTURE-99');
  assert.equal((await post(endpoint(lead), { confirm: true })).body.data.status, 'posted');
  assert.deepEqual(calls, [{ action: 'push', site: 700, event: 11, entity: 22 }, { action: 'check', site: 700, event: 11, entity: 22 }]);
});

test('DealerSocket DMS resolves linked leads without selecting between ambiguous or conflicting references', () => {
  const { dealerSocketOpportunity } = require('../lib/dealersocket-dms');
  const linked = { source: 'Nextgate', deal_id: 'NEXT-1', source_refs: [
    { source: 'DealerSocket', deal_id: 'DEALERSOCKET-700-11', site_id: '700', contact_id: '22' },
  ] };
  assert.equal(dealerSocketOpportunity(linked).entity, 22);
  linked.source_refs.push({ source: 'DealerSocket', deal_id: 'DEALERSOCKET-700-12', contact_id: '44' });
  assert.equal(dealerSocketOpportunity(linked), null);
  linked.source_refs[1].deal_id = 'DEALERSOCKET-700-11';
  assert.equal(dealerSocketOpportunity(linked), null);
});

test('department sessions get dealership-scoped, role-specific deliveries and read-only routes', async t => {
  const { request, records, user } = await api(t);
  const site = 'BYD South Morang';
  user.site = site;
  records.vehicles[0].vehicleCost = 21000;
  records.deliveries = [
    { _id: new ObjectId(), dealership: site, stock_number: 'RETAIL', customer_name: 'Retail buyer', finance_approval: 'Yes', requested_items: ['Tint'], notes: 'Private notes' },
    { _id: new ObjectId(), dealership: site, stock_number: 'FLEET', customer_name: 'Fleet buyer', fleet_company: 'Fleet Co', is_fleet: true, requested_items: ['Mats'] },
    { _id: new ObjectId(), dealership: 'Booran Cheltenham', stock_number: 'OTHER', is_fleet: true },
  ];
  for (const role of ['admin', 'finance', 'aftermarket', 'fleet']) {
    user.role = role;
    const { body, status } = await request('/department/deliveries?rooftop=All%20Locations');
    assert.equal(status, 200);
    assert.deepEqual(body.data.map(row => row.stockNumber).sort(), role === 'fleet' ? ['FLEET'] : ['FLEET', 'RETAIL']);
    assert.ok(body.data.every(row => row.dealership === site && row.notes === undefined));
    const retail = body.data.find(row => row.stockNumber === 'RETAIL');
    if (role === 'aftermarket') {
      assert.deepEqual(retail.jobs, ['Tint']);
      assert.equal(retail.customer, undefined);
    }
    if (role === 'fleet') assert.equal(body.data[0].fleetCompany, 'Fleet Co');
    if (retail) assert.equal(retail.financeApproval, role === 'finance' ? 'Yes' : undefined);
    assert.equal((await request('/department/deliveries?search=NO-MATCH')).body.pagination.total, 0);
    for (const path of ['/leads', '/inventory/action-items', '/unified/search?q=test', '/admin/staff', '/deliveries']) {
      assert.equal((await request(path)).status, 403);
    }
    assert.equal((await request('/appointments')).status, role === 'admin' ? 200 : 403);
    assert.equal((await request('/appointments', { method: 'POST', body: '{}' })).status, 403);
    const inventory = await request('/inventory/vehicles');
    assert.equal(inventory.status, role === 'aftermarket' ? 403 : 200);
    if (inventory.status === 200) {
      assert.deepEqual(inventory.body.data.map(row => row.stockNumber), ['S1']);
      assert.equal(inventory.body.data[0].vehicleCost, role === 'finance' ? 21000 : undefined);
    }
  }
});

test('hidden vehicles remain stored and sales consultants see only their own work', async (t) => {
  const { request, records, user } = await api(t);
  const hidden = records.vehicles[1];
  hidden.salesFloorHidden = true;
  const list = await request('/inventory/vehicles?status=all');
  assert.equal(list.status, 200);
  assert.equal(list.body.pagination.total, 1);
  assert.equal((await request(`/inventory/vehicles/${hidden._id}`)).status, 404);
  assert.equal((await request('/unified/search?q=S2')).body.data.vehicles.length, 0);
  user.role = 'super_admin';
  assert.equal((await request(`/inventory/vehicles/${hidden._id}`)).status, 404);
  assert.equal(records.vehicles.length, 3);

  user.role = 'sales_consultant';
  const own = String(user._id);
  records.leads[0].owner_id = own;
  records.appointments = [
    { _id: new ObjectId(), dealership: 'BYD South Morang', consultant_id: own, prospectName: 'My booking' },
    { _id: new ObjectId(), dealership: 'BYD South Morang', consultant_id: 'other', prospectName: 'Team booking' },
  ];
  records.sales_tasks = [
    { _id: new ObjectId(), dealership: 'BYD South Morang', assignee_id: own, status: 'open', title: 'My follow-up' },
    { _id: new ObjectId(), dealership: 'BYD South Morang', assignee_id: 'other', status: 'open', title: 'Team follow-up' },
  ];
  assert.deepEqual((await request('/leads')).body.data.map(row => row.name), ['Alice']);
  assert.deepEqual((await request('/appointments?consultantId=other')).body.data.map(row => row.prospectName), ['My booking']);
  assert.deepEqual((await request('/sales-tasks?status=open')).body.data.map(row => row.title), ['My follow-up']);
  assert.equal((await request('/team-activity')).status, 403);
  assert.equal((await request('/inventory/action-items')).body.data.length, 0);
  assert.equal((await request('/unified/search?q=S1')).body.data.vehicles.length, 0);
});

test('HTTP login, session expiry and logout enforce authentication', async (t) => {
  const { request, records } = await api(t);
  assert.equal((await request('/leads', { headers: { cookie: '' } })).status, 401);
  assert.equal((await request('/auth/login', { method: 'POST', body: JSON.stringify({ email: 'southmorang@booran.com', password: 'incorrect' }) })).status, 401);
  const login = await request('/auth/login', { method: 'POST', body: JSON.stringify({ email: 'SOUTHMORANG@booran.com', password: '123456' }) });
  assert.equal(login.status, 200);
  assert.equal(login.body.data.user.email, 'southmorang@booran.com');
  assert.match(login.headers.get('set-cookie'), /HttpOnly/);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await request('/auth/me', { headers: { cookie } })).status, 200);
  assert.equal((await request('/auth/logout', { method: 'POST', headers: { cookie } })).status, 200);
  assert.equal((await request('/leads', { headers: { cookie } })).status, 401);
  records.sessions.forEach((session) => { session.expiresAt = new Date(0); });
  assert.equal((await request('/auth/me')).status, 401);
});

test('SMS Campaign enquiries and Hyundai opportunities share the paginated, site-scoped queue', async (t) => {
  const { request, records, user } = await api(t);
  const date = '2026-11-06T00:00:00.000Z';
  const registration = { id: 'registration-1', firstName: 'Campaign', lastName: 'Enquiry', mobile: '0412345678', createdAt: date };
  const opportunity = { opportunity_id: '102', dealership_id: '10876', rooftop: 'South Morang Hyundai', customer_name: 'Hyundai Customer', opportunity_status: 'Up/Contacted' };
  const snapshot = { scope: 'south_morang_hyundai', readOnly: true, fetchedAt: date, records: [
    opportunity, { ...opportunity }, { ...opportunity, opportunity_id: '103', dealership_id: '999' },
  ] };
  const target = fixtureDb(records);
  const source = { collection(name) {
    if (name === 'leads') return fixtureDb({ leads: [registration] }).collection(name);
    if (name === 'south_morang_prospects') return fixtureDb({}).collection(name);
    assert.equal(name, 'settings');
    return { async findOne(query) { assert.deepEqual(query, { key: 'chrome-snapshot' }); return { value: JSON.stringify(snapshot) }; } };
  } };
  const synced = await syncSmsCampaign(target, source);
  assert.deepEqual(synced, { registrations: { status: 'fulfilled', value: 1 }, opportunities: { status: 'fulfilled', value: 1 } });
  const site = 'rooftop=South%20Morang%20Hyundai';
  const page = await request(`/leads?${site}&limit=1&page=2`);
  assert.equal(page.body.pagination.total, 2);
  assert.equal(page.body.data.length, 1);
  const enquiry = (await request(`/leads?${site}&source=SMS%20Campaign&search=Enquiry`)).body.data[0];
  assert.equal(enquiry.phone, '+61412345678');
  assert.equal(enquiry.source_channel, 'Campaign landing page');
  const dealerLead = (await request(`/leads?${site}&source=DealerSocket&status=following_up`)).body.data[0];
  assert.equal(dealerLead.source_stage, 'Up/Contacted');
  assert.equal(dealerLead.created_at, date);
  const assigned = await request(`/leads/${dealerLead.id}/assignment`, { method: 'PATCH', body: JSON.stringify({ assigneeId: String(user._id), expectedOwnerId: null }) });
  assert.equal(assigned.status, 200);
  opportunity.opportunity_status = 'Lost';
  snapshot.records = [opportunity];
  await syncSmsCampaign(target, source);
  const after = await request(`/leads?${site}&source=DealerSocket&assignment=assigned`);
  assert.equal(after.body.pagination.total, 1);
  assert.equal(after.body.data[0].id, dealerLead.id);
  assert.equal(after.body.data[0].source_stage, 'Lost');
  assert.equal(after.body.data[0].status, 'following_up');
  assert.equal((await request(`/daily-oversight?${site}`)).body.data.dealerSocket, null,
    'an opportunity closed in the source no longer counts as an active DealerSocket prospect');
  user.site = 'South Morang Kia';
  assert.equal((await request(`/leads?${site}&source=DealerSocket`)).body.pagination.total, 0);
  assert.equal((await request(`/leads/${enquiry.id}`)).status, 404);
});

test('DealerSocket owners populate scoped staff rows and preserve manager allocations on replay', async t => {
  const { request, records } = await api(t);
  const site = 'South Morang Hyundai';
  const staff = [
    { name: 'Isaac Bugeja', role: 'sales_consultant', site },
    { name: 'Kris Liberi', role: 'sales_consultant', site },
    { name: 'Quoc Truong', role: 'sales_manager', site, allocation_only: true },
    { name: 'George Simogiannis', role: 'sales_consultant', site: 'South Morang Kia' },
    { name: 'First Smith', role: 'sales_consultant', site },
    { name: 'Second Smith', role: 'sales_consultant', site },
  ].map(person => ({ ...person, _id: new ObjectId(), active: true }));
  records.users.push(...staff);
  const owners = ['Bugeja', 'Libreri', 'Truong', 'Simogiannis', 'Smith', 'Carsales Webleads', 'Bugeja'];
  const snapshot = { scope: 'south_morang_hyundai', readOnly: true, fetchedAt: '2026-11-06T01:00:00Z',
    records: owners.map((owner, index) => ({ opportunity_id: String(index + 1), dealership_id: '10876',
      rooftop: site, customer_name: `Imported ${index}`, assigned_salesperson: owner,
      opportunity_status: index === 6 ? 'Lost' : 'Up/Contacted' })) };
  const source = { collection(name) {
    return ['leads', 'south_morang_prospects'].includes(name) ? fixtureDb({}).collection(name) : { findOne: async () => ({ value: JSON.stringify(snapshot) }) };
  } };
  const target = { ...fixtureDb(records), client: { withSession: async callback => callback({ withTransaction: async operation => operation() }) } };
  const outcome = await syncSmsCampaign(target, source);
  assert.equal(outcome.opportunities.status, 'fulfilled', outcome.opportunities.reason?.message);
  const imported = records.leads.filter(lead => lead.source === 'DealerSocket');
  const byName = new Map(imported.map(lead => [lead.customer_name, lead]));
  assert.equal(byName.get('Imported 0').owner_id, String(staff[0]._id));
  assert.equal(byName.get('Imported 1').owner_id, String(staff[1]._id));
  assert.equal(byName.get('Imported 2').owner_id, String(staff[2]._id), 'managers are eligible recipients under the updated scope');
  for (const index of [3, 4, 5, 6]) assert.equal(byName.get(`Imported ${index}`).owner_id, undefined);
  const dashboard = (await request('/daily-oversight?rooftop=South%20Morang%20Hyundai')).body.data;
  assert.equal(dashboard.summary.activeProspects, 6);
  assert.equal(dashboard.dealerSocket.active, 6);
  assert.equal(dashboard.dealerSocket.assigned, 3);
  assert.equal(dashboard.dealerSocket.snapshotAt, snapshot.fetchedAt);
  assert.ok(dashboard.workday.members.some(person => person.name === 'Quoc Truong'));
  assert.equal(dashboard.unassigned.length, 3, 'ambiguous, other-site and source bucket owners stay in the allocation queue');

  const first = byName.get('Imported 0');
  const second = byName.get('Imported 1');
  const assigned = await request(`/leads/${first._id}/assignment`, { method: 'PATCH',
    body: JSON.stringify({ assigneeId: String(staff[1]._id), expectedOwnerId: first.owner_id }) });
  assert.equal(assigned.status, 200);
  second.diary_entries.push({ author: 'Salesperson', note: 'Keep this note', date: new Date().toISOString() });
  records.sales_tasks = [{ _id: new ObjectId(), dealership: site, lead_id: String(second._id),
    status: 'open', assignee_id: String(staff[1]._id) }];
  snapshot.records[0].assigned_salesperson = 'Truong';
  snapshot.records[1].assigned_salesperson = 'Bugeja';
  await syncSmsCampaign(target, source);
  assert.equal(first.owner_id, String(staff[1]._id), 'a manager allocation survives subsequent DealerSocket changes');
  assert.equal(second.owner_id, String(staff[0]._id), 'source-owned assignments follow the current source owner');
  assert.equal(records.sales_tasks[0].assignee_id, String(staff[0]._id));
  const entries = second.diary_entries.length;
  await syncSmsCampaign(target, source);
  assert.equal(second.diary_entries.length, entries, 'replays do not duplicate assignment notes');
  assert.ok(second.diary_entries.some(entry => entry.note === 'Keep this note'));
});

test('Hyundai DealerSocket login IDs resolve to existing staff without changing manager allocations', async t => {
  const { records } = await api(t);
  const site = 'South Morang Hyundai';
  const people = ['Isaac Bugeja', 'George Simogiannis', 'Khan Cetin'].map(name => ({
    _id: new ObjectId(), name, active: true, role: 'sales_consultant', site,
  }));
  records.users.push(...people);
  const rows = ['s7xisaacb', 's7xgsimo', 's7xkhanc'].map((assignee, index) => ({
    id: String(900 + index), site: '10876', franchise: site, name: `Customer ${index}`, assignee,
    status: 'Up/Contacted', capturedAt: '2026-11-11T09:00:00Z',
  }));
  const source = fixtureDb({ south_morang_prospects: rows });
  const target = { ...fixtureDb(records), client: { withSession: async fn => fn({ withTransaction: async fn => fn() }) } };
  let result = await syncSmsCampaign(target, source);
  assert.equal(result.opportunities.status, 'fulfilled', result.opportunities.reason?.message);
  for (const [index, person] of people.entries()) {
    const lead = records.leads.find(row => row.deal_id === `DEALERSOCKET-10876-${900 + index}`);
    assert.equal(lead.owner_id, String(person._id));
    assert.equal(lead.owner_name, person.name);
    assert.equal(lead.owner_source, 'dealersocket');
  }
  const lead = records.leads.find(row => row.deal_id === 'DEALERSOCKET-10876-900');
  lead.owner_id = String(people[1]._id);
  lead.assigned_by = 'manager';
  const noteCount = lead.diary_entries.length;
  result = await syncSmsCampaign(target, source);
  assert.equal(result.opportunities.status, 'fulfilled');
  assert.equal(lead.owner_id, String(people[1]._id));
  assert.equal(lead.diary_entries.length, noteCount);
  people[2].site = 'South Morang Kia';
  const third = records.leads.find(row => row.deal_id === 'DEALERSOCKET-10876-902');
  third.owner_id = null;
  await syncSmsCampaign(target, source);
  assert.equal(third.owner_id, null, 'a login alias cannot grant dealership access');
});

test('cross-site manager surnames with franchise labels resolve uniquely and respect existing allocations', async () => {
  const luca = { _id: new ObjectId(), name: 'Luca Molinaro', role: 'manager', site: 'South Morang', allowedSites: ['South Morang'], active: true };
  const les = { _id: new ObjectId(), name: 'Les Vogdanis', role: 'manager', site: 'South Morang', allowedSites: ['South Morang'], active: true };
  const records = { users: [luca, les], leads: [] }, now = new Date().toISOString();
  const rows = [
    { id: 'manager-kia', site: '10755', franchise: 'South Morang Kia Used Cars', name: 'Fixture one', assignee: 'Molinaro (Kia)', status: 'Up/Contacted', capturedAt: now },
    { id: 'manager-chery', site: '10755', franchise: 'Chery South Morang', name: 'Fixture two', assignee: 'Molinaro (Kia)', status: 'Up/Contacted', capturedAt: now },
    { id: 'manager-les', site: '10755', franchise: 'South Morang Kia', name: 'Fixture three', assignee: 'Vogdanis', status: 'Up/Contacted', capturedAt: now },
  ];
  const db = fixtureDb(records), source = fixtureDb({ south_morang_prospects: rows });
  let result = await syncSmsCampaign(db, source);
  assert.equal(result.opportunities.status, 'fulfilled', result.opportunities.reason?.message);
  for (const row of records.leads) assert.equal(row.owner_id, String(row.deal_id.endsWith('manager-les') ? les._id : luca._id));
  const first = records.leads[0]; first.assigned_by = 'manager'; first.owner_id = String(les._id);
  await syncSmsCampaign(db, source); assert.equal(first.owner_id, String(les._id));
  records.users.push({ ...luca, _id: new ObjectId(), name: 'Another Molinaro' });
  const second = records.leads.find(row => row.dealership_name === 'Chery South Morang'); second.owner_id = null;
  await syncSmsCampaign(db, source); assert.equal(second.owner_id, null, 'an ambiguous surname cannot select a manager');
  records.users.pop(); luca.allowedSites = ['South Morang Hyundai']; luca.site = 'South Morang Hyundai';
  await syncSmsCampaign(db, source); assert.equal(second.owner_id, null, 'the franchise label cannot grant site access');
});

test('the current South Morang collection replaces stale snapshot counts across the correct dealerships', async t => {
  const { request, records } = await api(t);
  records.users.push({ _id: new ObjectId(), name: 'Isaac Bugeja', role: 'sales_consultant', site: 'South Morang Hyundai', active: true });
  const snapshot = { scope: 'south_morang_hyundai', readOnly: true, fetchedAt: '2026-11-06T01:00:00Z',
    records: ['101', '201', '103'].map(id => ({ opportunity_id: id, dealership_id: '10876', rooftop: 'South Morang Hyundai',
      customer_name: 'Previous name', opportunity_status: id === '103' ? 'Lost' : 'Up/Contacted', assigned_salesperson: 'Bugeja' })) };
  const sourceRows = { settings: [{ key: 'chrome-snapshot', value: JSON.stringify(snapshot) }] };
  const source = fixtureDb(sourceRows);
  let writtenOperations = 0;
  const storage = fixtureDb(records);
  const target = { collection: name => {
    const collection = storage.collection(name);
    return { ...collection, bulkWrite: async operations => {
      writtenOperations += operations.length;
      return collection.bulkWrite(operations);
    } };
  }, client: { withSession: async callback => callback({ withTransaction: async operation => operation() }) } };
  assert.equal((await syncSmsCampaign(target, source)).opportunities.status, 'fulfilled');
  const existing = records.leads.find(lead => lead.deal_id === 'DEALERSOCKET-10876-101');
  const previous = records.leads.find(lead => lead.deal_id === 'DEALERSOCKET-10876-201');
  previous.diary_entries.push({ author: 'Manager', note: 'Keep historical notes' });
  const capturedAt = '2026-11-11T09:08:00.063Z';
  sourceRows.south_morang_prospects = [
    { id: '101', contactId: 'c1', site: '10876', franchise: 'South Morang Hyundai', name: 'Alice Updated',
      status: 'Up/Contacted', assignee: 'Bugeja', vehicle: 'Hyundai Tucson', capturedAt },
    { id: '103', site: '10876', franchise: 'South Morang Hyundai Used Cars', name: 'Used customer', status: 'Up/Contacted', capturedAt },
    { id: '101', contactId: 'c1', site: '10755', franchise: 'South Morang Kia Used Cars', name: 'Different customer', status: 'Up/Contacted', assignee: 'Bugeja', capturedAt },
    { id: '104', site: '10755', franchise: 'Chery South Morang', name: 'Chery customer', status: 'Worksheet', capturedAt },
    { id: '999', site: '999', franchise: 'South Morang Hyundai', name: 'Other dealership', status: 'Unqualified', capturedAt },
  ];
  sourceRows.contacts = [{ dealerSocketContactId: 'c1', firstName: 'Alice', lastName: 'Updated', mobile: '0412345678' }];
  const imported = await syncSmsCampaign(target, source);
  assert.equal(imported.opportunities.status, 'fulfilled', imported.opportunities.reason?.message);
  assert.equal(imported.opportunities.value, 4);
  assert.equal(existing.customer_name, 'Alice Updated');
  assert.equal(existing.customer_phone, '+61412345678');
  assert.equal(existing.vehicle_model, 'Hyundai Tucson');
  assert.equal(records.leads.find(lead => lead.deal_id === 'DEALERSOCKET-10876-103').status, 'following_up',
    'an unedited source status follows the current feed when a prospect becomes active again');
  assert.equal(previous.sms_campaign.active, false);
  assert.equal(previous.diary_entries.at(-1).note, 'Keep historical notes');
  const kia = records.leads.find(lead => lead.deal_id === 'DEALERSOCKET-10755-101');
  assert.equal(kia.dealership_name, 'South Morang Kia');
  assert.equal(kia.customer_phone, '', 'a contact ID with a different customer name cannot supply a phone number');
  assert.equal(kia.owner_id, undefined, 'a Hyundai-only account cannot receive a Kia prospect');
  assert.equal(records.leads.filter(lead => lead.deal_id === 'DEALERSOCKET-10876-101').length, 1, 'the prior opportunity keeps its identity');
  const dashboard = (await request('/daily-oversight?rooftop=South%20Morang')).body.data;
  assert.equal(dashboard.dealerSocket.active, 4);
  assert.equal(dashboard.dealerSocket.snapshotAt, capturedAt);
  assert.ok(dashboard.members.every(person => person.leads.every(lead => lead._id !== String(previous._id))),
    'retired source records do not appear as current prospects just because they were assigned today');
  assert.equal((await request('/daily-oversight?rooftop=South%20Morang%20Hyundai')).body.data.dealerSocket.active, 2);
  assert.equal((await request('/leads?dealership=South%20Morang%20Hyundai&status=following_up')).body.pagination.total, 2);
  assert.equal((await request('/unified/summary?rooftop=South%20Morang%20Hyundai')).body.data.crm.totalLeads, 2);
  existing.customer_phone = '+61400000000';
  existing.booran_edited_fields = ['customer_phone'];
  kia.status = 'lost';
  kia.booran_edited_fields = ['status'];
  sourceRows.contacts[0].mobile = '0433333333';
  writtenOperations = 0;
  await syncSmsCampaign(target, source);
  assert.equal(writtenOperations, 0, 'an unchanged source skips redundant per-record updates');
  assert.equal(existing.customer_phone, '+61400000000', 'local contact edits survive source refresh');
  assert.equal(kia.status, 'lost', 'a locally reviewed outcome survives source refresh');
  sourceRows.south_morang_prospects = [];
  assert.equal((await syncSmsCampaign(target, source)).opportunities.status, 'rejected', 'an empty new feed cannot resurrect the older snapshot');
  assert.equal(previous.sms_campaign.active, false);
});

test('batched reports preserve scoped counts, hidden inventory and cost permissions', async t => {
  const { request, records, user } = await api(t);
  records.leads[0].owner_id = String(user._id);
  records.leads[1].owner_id = 'other';
  Object.assign(records.vehicles[0], { totalStockCost: 15000, accumulatedHoldingCost: 500 });
  Object.assign(records.vehicles[1], { totalStockCost: 25000, accumulatedHoldingCost: 1000 });
  records.vehicles.push({ _id: new ObjectId(), rooftopName: 'BYD South Morang', salesFloorHidden: true, daysInStock: 999, totalStockCost: 999999 });
  records.rooftops = [{ name: 'BYD South Morang' }, { name: 'South Morang Kia' }, { name: 'Booran Cheltenham' }];
  const crm = (await request('/crm/stats')).body.data;
  assert.equal(crm.totalLeads, 2);
  assert.equal(crm.newLeads, 1);
  assert.equal(crm.sold, 1);
  assert.equal(crm.conversionRate, '50.0%');
  const inventory = (await request('/inventory/stats')).body.data;
  assert.equal(inventory.totalVehicles, 2);
  assert.equal(inventory.totalStockCost, 40000);
  assert.equal(inventory.totalHoldingCost, 1500);
  assert.equal(inventory.avgDaysInStock, 51);
  assert.equal(inventory.openActionItems, 1);
  const summary = (await request('/unified/summary')).body.data;
  assert.deepEqual(summary.crm, { totalLeads: 2, followingUp: 0, newLeads: 1 });
  assert.deepEqual(summary.inventory, { totalVehicles: 2, agingOver90Days: 1, openActionItems: 1 });
  assert.equal(summary.system.activeRooftops, 2);
  user.role = 'sales_consultant';
  assert.equal((await request('/crm/stats')).body.data.totalLeads, 1);
  const ownInventory = (await request('/inventory/stats')).body.data;
  assert.equal(ownInventory.totalVehicles, 2);
  assert.equal(ownInventory.openActionItems, 0);
  assert.equal(Object.hasOwn(ownInventory, 'totalStockCost'), false);
  assert.equal(Object.hasOwn(ownInventory, 'totalHoldingCost'), false);
});

test('HTTP filters and pagination scope results and totals to authorised dealerships', async (t) => {
  const { request } = await api(t);
  let result = await request('/leads?limit=1&page=2&sortBy=customer_name&sortOrder=asc');
  assert.equal(result.body.pagination.total, 2);
  assert.equal(result.body.data[0].name, 'Bob');
  result = await request('/leads?status=new_lead&dealership=BYD%20South%20Morang&search=Alice&owner=Alex');
  assert.equal(result.body.pagination.total, 1);
  assert.equal(result.body.data[0].vehicle, 'BYD Seal');
  assert.equal((await request('/leads?rooftop=Booran%20Cheltenham')).body.pagination.total, 0);
  result = await request('/inventory/vehicles?category=Used&agingBucket=90%2B&status=In%20Stock');
  assert.equal(result.body.pagination.total, 1);
  assert.equal(result.body.data[0].stockNumber, 'S1');
  assert.equal((await request('/inventory/vehicles/C1')).status, 404);
  assert.equal((await request('/leads?status=new_lead&status=sold')).status, 400);
  assert.deepEqual((await request('/leads?attention=true')).body.data.map((lead) => lead.name), ['Alice']);
});
test('HTTP super admin can read all dealerships while global data stays restricted for managers', async (t) => {
  const { request, user } = await api(t);
  assert.equal((await request('/inventory/feed-logs')).status, 403);
  assert.equal((await request('/crm/organization')).status, 403);
  user.role = 'super_admin';
  assert.equal((await request('/leads')).body.pagination.total, 3);
  assert.equal((await request('/inventory/vehicles/C1')).status, 200);
});

test('BYD inventory displays and searches saved Virtual Yard plates when the stock record has no plate', async t => {
  const { request, records } = await api(t);
  const stock = records.vehicles[0];
  const site = stock.rooftopName;
  stock.external = { virtualyard: { site, registration: ' byd123 ' } };
  records.vehicles.push({ ...stock, _id: new ObjectId(), rooftopName: 'South Morang Kia' });

  const search = await request('/inventory/vehicles?status=all&search=byd123');
  assert.equal(search.status, 200, search.body.error);
  assert.deepEqual(search.body.data.map(row => row.rego), ['BYD123']);
  assert.equal((await request(`/inventory/vehicles/${stock._id}`)).body.data.rego, 'BYD123');

  stock.rego = 'BYD456';
  assert.equal((await request(`/inventory/vehicles/${stock._id}`)).body.data.rego, 'BYD456');
  assert.equal((await request('/inventory/vehicles?status=all&search=byd123')).body.pagination.total, 0);

  delete stock.rego;
  stock.external.virtualyard.registration = 'Not registered';
  assert.equal((await request(`/inventory/vehicles/${stock._id}`)).body.data.rego, undefined);
});

test('South Morang Cluster respects site access and BYD stock recovers saved details without inventing cost', async t => {
  const { request, records, user } = await api(t);
  const stock = records.vehicles[0], site = stock.rooftopName;
  stock.external = { virtualyard: { site, title: '2025 BYD Seal Premium', vin: '6T9P01V97PANA4001', buildDate: '03/2025',
    registration: 'BYD123', priceAud: 45000, odometer: 1000 } };
  stock.daysInStock = 365;
  records.vehicles.push({ ...records.vehicles[1], _id: new ObjectId(), stockNumber: 'HY1', rooftopName: 'South Morang Hyundai' });
  const url = '/inventory/vehicles?status=all&rooftop=South%20Morang%20Cluster';
  const response = await request(url);
  assert.equal(response.status, 200, response.body.error);
  assert.deepEqual(response.body.data.map(row => row.rooftopName).sort(), ['BYD South Morang', 'South Morang Hyundai']);
  const byd = response.body.data.find(row => row.rooftopName === site);
  assert.equal(byd.sourceTitle, '2025 BYD Seal Premium');
  assert.equal(byd.advertisedPrice, 45000);
  assert.equal(byd.vin, '6T9P01V97PANA4001');
  assert.equal(byd.year, 2025);
  assert.equal(byd.accumulatedHoldingCost, null);
  stock.totalStockCost = 30000;
  assert.equal((await request(url)).body.data.find(row => row.rooftopName === site).accumulatedHoldingCost, 2250);
  user.allowedSites = [site];
  assert.deepEqual((await request(url)).body.data.map(row => row.rooftopName), [site]);
  const saved = await request('/leads', { method: 'POST', body: JSON.stringify({ name: 'Test', dealership_name: 'South Morang Cluster' }) });
  assert.ok([400, 403].includes(saved.status));
});

test('customer history lists its trade-ins and approved allowance without exposing offers or another customer', async t => {
  const { request, records } = await api(t);
  const lead = records.leads[0], appraisal = new ObjectId(), date = '2026-12-02T10:00:00Z';
  records.appraisals = [{ _id: appraisal, lead_id: String(lead._id), dealership: lead.dealership_name,
    rego: 'TEST01', make: 'Toyota', model: 'Kluger', workflow_status: 'valued', valuation_state: 'approved', createdAt: date,
    valuation: { amount_cents: 1000000 }, offers: [{ amount_cents: 1200000, notes: 'Private' }] },
  { _id: new ObjectId(), dealership: lead.dealership_name, lead_id: String(records.leads[1]._id), rego: 'WRONG' }];
  records.deals = [{ _id: new ObjectId(), dealership: lead.dealership_name, lead_id: String(lead._id),
    appraisal_id: appraisal, status: 'registered', stockNumber: 'PURCHASE', createdAt: date }];
  const history = await request(`/leads/${lead._id}/history`);
  assert.equal(history.status, 200, history.body.error);
  assert.equal(history.body.data.tradeIns.length, 1);
  const [trade] = history.body.data.tradeIns;
  assert.equal(trade.id, String(appraisal));
  assert.equal(trade.allowanceCents, 1000000);
  assert.equal(trade.deal.stockNumber, 'PURCHASE');
  assert.equal(trade.offers, undefined);
});

test('HTTP lead mutations preserve the same view model and server-authored notes', async (t) => {
  const { request, records } = await api(t);
  const id = records.leads[0]._id;
  let result = await request(`/leads/${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'following_up', assignedTo: 'Sam', newNote: 'Called Alice', author: 'Spoofed' }) });
  assert.equal(result.status, 200);
  assert.equal(result.body.data.name, 'Alice');
  assert.equal(result.body.data.vehicle, 'BYD Seal');
  assert.equal(result.body.data.owner_name, 'Sam');
  assert.equal(result.body.data.diary_entries[0].author, 'South Morang Manager');
  assert.equal((await request(`/leads/${id}`)).body.data.name, 'Alice');
  result = await request('/leads', { method: 'POST', body: JSON.stringify({ name: 'Dora', dealership_name: 'South Morang Kia', vehicle_make: 'Kia', vehicle_model: 'EV3' }) });
  assert.equal(result.status, 201);
  assert.equal(result.body.data.vehicle, 'Kia EV3');
  assert.equal((await request('/unified/search?q=Dora')).body.data.leads[0].name, 'Dora');
  assert.equal((await request(`/leads/${id}`, { method: 'PATCH', body: JSON.stringify({ dealership_name: 'Booran Cheltenham' }) })).status, 403);
});
test('HTTP invalid request bodies and field types return 400 without corrupting records', async (t) => {
  const { request, records } = await api(t);
  for (const body of ['null', '[]', '{', JSON.stringify({ name: { invalid: true } })]) {
    assert.equal((await request('/leads', { method: 'POST', body })).status, 400);
  }
  for (const change of [{ customer_name: {} }, { status: 'anything' }, { newNote: {} }, { tradeIn: { $set: 'x' } }]) {
    assert.equal((await request(`/leads/${records.leads[0]._id}`, { method: 'PATCH', body: JSON.stringify(change) })).status, 400);
  }
  assert.equal(records.leads[0].customer_name, 'Alice');
  assert.equal((await request('/inventory/action-items/invalid', { method: 'PATCH', body: '{}' })).status, 400);
});
test('HTTP retires new holds and still releases the exact legacy hold', async (t) => {
  const { request, records } = await api(t);
  const hold = (stock) => request(`/inventory/vehicles/${stock}/soft-hold`, { method: 'POST', body: JSON.stringify({ prospectName: 'Alice', consultant: 'Spoofed' }) });
  const release = (stock, expected = records.vehicles.find((vehicle) => vehicle.stockNumber === stock)?.softHold || { holdId: 'not-current' }) => request(`/inventory/vehicles/${stock}/release-hold`, { method: 'POST', body: JSON.stringify({ holdId: expected.holdId, heldAt: expected.heldAt }) });
  assert.equal((await hold('S1')).status, 410);
  assert.equal(records.vehicles[0].status, 'In Stock');
  assert.equal((await hold('S2')).status, 410);
  assert.equal((await release('S2')).status, 409);
  assert.equal(records.vehicles[1].status, 'Sold');
  assert.equal((await release('C1')).status, 404);
  records.vehicles[0].status = 'Soft Hold';
  records.vehicles[0].softHold = { holdId: 'legacy', held: true, expiresAt: new Date(0).toISOString() };
  const expired = await request('/inventory/vehicles/S1');
  assert.equal(expired.body.data.status, 'In Stock');
  assert.equal(expired.body.data.softHold.held, false);
  const available = await request('/inventory/vehicles?status=In%20Stock');
  assert.deepEqual(available.body.data.map((vehicle) => vehicle.stockNumber), ['S1']);
  assert.equal((await request('/inventory/vehicles?status=Soft%20Hold')).body.pagination.total, 0);
  assert.equal((await release('S1', { holdId: 'previous' })).status, 409);
  assert.equal(records.vehicles[0].status, 'Soft Hold');
  assert.equal((await release('S1')).status, 200);
  assert.equal((await release('S1')).status, 409);
});

test('distinct Nextgate enquiries are new leads with one manager merge suggestion', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-05T00:00:00Z') });
  const secret = 'nextgate-test-secret-00000001';
  const previous = process.env.NEXGATE_WEBHOOK_SECRET;
  process.env.NEXGATE_WEBHOOK_SECRET = secret;
  t.after(() => { if (previous === undefined) delete process.env.NEXGATE_WEBHOOK_SECRET; else process.env.NEXGATE_WEBHOOK_SECRET = previous; });
  const { request, records } = await api(t);
  const site = 'South Morang Hyundai';
  const [, sellerIdentifier] = require('../lib/nexgate-client').DEALERSHIPS.find(([name]) => name === site);
  const old = { _id: new ObjectId(), source: 'Nextgate', dealership_name: site,
    customer_name: 'Returning Customer', customer_phone: '0412345678', customer_email: 'returning@example.test',
    vehicle_make: 'Hyundai', vehicle_model: 'Santa Fe', owner_name: 'Existing assignee',
    status: 'following_up', created_at: '2026-07-18T04:07:42Z' };
  const emailMatch = { ...old, _id: new ObjectId(), customer_name: 'Possible match', customer_phone: '0498765432',
    customer_email: '', alternate_emails: ['returning@example.test'] };
  const foreign = { ...old, _id: new ObjectId(), dealership_name: 'South Morang Kia' };
  records.leads.push(old, emailMatch, foreign);
  const event = { sellerIdentifier, customer: { id: 'returning-customer', firstName: 'Returning', lastName: 'Customer',
    mobilePhone: '0412 345 678', email: 'RETURNING@example.test' },
    lead: { id: 'cx9-enquiry', leadCreatedDate: '2026-12-04T21:37:00Z', leadSource: 'carsales', stage: 'Contacted',
      item: { make: 'Mazda', model: 'CX-9', stockNumber: 'EXAMPLE-CX9' } } };
  const send = (data = event) => request('/integrations/nexgate/leads', { method: 'POST',
    headers: { authorization: 'Bearer ' + secret, cookie: '' }, body: JSON.stringify(data) });
  assert.equal((await send()).body.data.inserted, 1);
  assert.equal((await send()).body.data.inserted, 0);
  const queue = await request('/leads?rooftop=South+Morang+Hyundai&status=new_lead&assignment=unassigned');
  assert.equal(queue.body.pagination.total, 1);
  const incoming = queue.body.data[0];
  assert.equal(incoming.status, 'new_lead');
  assert.equal(incoming.vehicle, 'Mazda CX-9');
  assert.equal(incoming.source_stage, 'Contacted');
  assert.equal(incoming.stock_number, 'EXAMPLE-CX9');
  assert.equal(old.vehicle_model, 'Santa Fe');
  assert.equal(old.status, 'following_up');
  assert.equal(old.source_refs, undefined);

  const reviews = await request('/merge-requests?rooftop=South+Morang+Hyundai');
  assert.equal(reviews.body.pagination.total, 1);
  const [review] = reviews.body.data;
  assert.equal(review.requestedName, 'Nextgate');
  assert.equal(review.incomingIsSaved, true);
  assert.equal(review.incoming._id, incoming._id);
  assert.equal(review.incomingSurvivorId, incoming._id);
  assert.deepEqual(review.candidates.map(row => row._id), [String(old._id), String(emailMatch._id)]);
  const resolve = await request('/merge-requests/' + review.id + '/resolve', { method: 'POST', body: JSON.stringify({
    primaryId: incoming._id, candidateId: String(old._id), keepIncoming: true, confirmed: true,
    expectedUpdatedAt: review.updatedAt, reviewVersion: review.reviewVersion,
  }) });
  assert.equal(resolve.status, 200, resolve.body.error);
  assert.equal(resolve.body.data._id, incoming._id);
  assert.equal(old.merged_into, incoming._id);
  assert.equal((await send()).body.data.inserted, 0);
  assert.equal((await request('/merge-requests')).body.pagination.total, 0);

  const later = { ...event, lead: { ...event.lead, id: 'second-distinct-enquiry' } };
  assert.equal((await send(later)).body.data.inserted, 1);
  const [nextReview] = (await request('/merge-requests')).body.data;
  const merged = await request('/leads/' + nextReview.incoming._id + '/merge', { method: 'POST',
    body: JSON.stringify({ duplicateId: incoming._id, confirmSameCustomer: true }) });
  assert.equal(merged.status, 200, merged.body.error);
  assert.equal((await request('/merge-requests')).body.pagination.total, 0);
  assert.equal((await send(later)).body.data.inserted, 0);

});

test('overnight SMHY Nextgate enquiries and merge suggestions release together', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-04T07:15:00Z') });
  const { request, records } = await api(t);
  records.sessions[0].expiresAt = new Date('2026-12-05T03:00:00Z');
  const site = 'South Morang Hyundai';
  const [, seller] = require('../lib/nexgate-client').DEALERSHIPS.find(([name]) => name === site);
  records.leads.push({ _id: new ObjectId(), source: 'Website', dealership_name: site, status: 'sold',
    customer_name: 'Example Customer', customer_email: 'match@example.test', created_at: '2026-07-18T00:10:00Z' });
  const { importCustomers } = require('../lib/nexgate-sync');
  const imported = await importCustomers(fixtureDb(records), seller, [{
    id: 'email-match', firstName: 'Example', lastName: 'Customer', email: 'MATCH@example.test',
    lead: { id: 'held-new-enquiry', leadCreatedDate: '2026-12-04T07:14:00Z', stage: 'New' },
  }]);
  assert.equal(imported.inserted, 1);
  const path = '/leads?rooftop=South+Morang+Hyundai&status=new_lead&assignment=unassigned';
  const suggestions = '/merge-requests?rooftop=South+Morang+Hyundai';
  const hidden = '/merge-requests/' + records.lead_merge_requests[0]._id + '/status?primaryId=' + records.leads[3]._id;
  assert.equal((await request(path)).body.pagination.total, 0);
  assert.equal((await request(suggestions)).body.pagination.total, 0);
  assert.equal((await request(hidden)).status, 404);
  t.mock.timers.setTime(Date.parse('2026-12-04T13:01:00Z'));
  assert.equal((await request(path)).body.pagination.total, 1);
  assert.equal((await request(suggestions)).body.data[0].incomingIsSaved, true);
});

test('Nextgate events populate the scoped queue immediately, and replay preserves an allocation', async (t) => {
  const secret = 'nextgate-test-secret-00000001';
  const previous = process.env.NEXGATE_WEBHOOK_SECRET;
  process.env.NEXGATE_WEBHOOK_SECRET = secret;
  t.after(() => { if (previous === undefined) delete process.env.NEXGATE_WEBHOOK_SECRET; else process.env.NEXGATE_WEBHOOK_SECRET = previous; });
  const { request, records, user } = await api(t);
  const [, sellerIdentifier] = require('../lib/nexgate-client').DEALERSHIPS[0];
  const event = {
    sellerIdentifier,
    customer: { id: 'test-customer', firstName: 'New', lastName: 'Prospect', email: 'test@example.com' },
    lead: { id: 'test-enquiry', leadCreatedDate: '2026-11-07T08:00:00Z', leadSource: 'carsales', stage: 'New' },
  };
  const put = (data, authorization = '') => request('/integrations/nexgate/leads', { method: 'POST', headers: { authorization, cookie: '' }, body: JSON.stringify(data) });
  assert.equal((await put(event)).status, 401);
  const authorization = `Bearer ${secret}`;
  assert.equal((await put({ ...event, sellerIdentifier: 'unknown' }, authorization)).status, 400);
  assert.equal((await put(event, authorization)).body.data.inserted, 1);
  const filter = '/leads?source=Nextgate&channel=carsales&assignment=unassigned&limit=1';
  const list = await request(filter);
  assert.equal(list.body.pagination.total, 1);
  assert.equal(list.body.data[0].dealership, 'South Morang Kia');
  assert.equal((await request(`${filter}&dealership=Booran%20Cheltenham`)).body.pagination.total, 0);
  const id = list.body.data[0]._id;
  const own = { _id: new ObjectId(), name: 'Eligible salesperson', email: 'sales@example.com', active: true, role: 'sales_consultant', site: 'South Morang Kia' };
  const other = { ...own, _id: new ObjectId(), name: 'Other site', site: 'Booran Cheltenham' };
  records.users.push(own, other);
  records.appraisals = [{ _id: new ObjectId(), dealership: 'South Morang Kia', lead_id: id, owner_id: null }];
  const assign = (person, expectedOwnerId = null) => request(`/leads/${id}/assignment`, { method: 'PATCH', body: JSON.stringify({ assigneeId: person && String(person._id), expectedOwnerId }) });
  for (const role of ['dealer_principal', 'general_manager', 'sales_manager', 'manager']) {
    user.role = role;
    const options = await request(`/leads/${id}/assignees`);
    assert.deepEqual(options.body.data.map(item => item.name).sort(), [own.name, user.name].sort());
  }
  assert.equal((await assign(other)).status, 403);
  assert.equal((await assign(own)).body.data.owner_id, String(own._id));
  assert.equal(records.appraisals[0].owner_id, String(own._id));
  assert.equal((await assign(user)).status, 409);
  assert.equal((await request(filter)).body.pagination.total, 0);
  assert.equal((await put({ ...event, lead: { ...event.lead, stage: 'Contacted' } }, authorization)).body.data.inserted, 0);
  assert.equal((await request(`/leads/${id}`)).body.data.owner_name, own.name);
  assert.equal((await request(`/leads/${id}`)).body.data.source_stage, 'Contacted');
  const consultantToken = 'd'.repeat(64);
  records.sessions.push({ _id: createHash('sha256').update(consultantToken).digest('hex'), userId: own._id, expiresAt: new Date(Date.now() + 60000) });
  const headers = { authorization: `Bearer ${consultantToken}` };
  assert.equal((await request('/leads', { headers })).body.pagination.total, 1);
  assert.equal((await request(`/leads/${id}/assignees`, { headers })).status, 403);
  assert.equal((await request(`/leads/${records.leads[1]._id}`, { headers })).status, 404);
  assert.equal((await assign(null, String(own._id))).body.data.owner_id, null);
  assert.equal((await request('/leads', { headers })).body.pagination.total, 0);
});

test('a registered deal marks a vehicle pending and unavailable inventory blocks new deals', async (t) => {
  const { request, records } = await api(t);
  const leadId = String(records.leads[1]._id);
  const register = (stockNumber) => request(`/leads/${leadId}/deals`, { method: 'POST', body: JSON.stringify({ stockNumber }) });
  assert.equal((await register('S2')).status, 409);
  const vehicle = { _id: new ObjectId(), stockNumber: 'K-PENDING', rooftopName: 'South Morang Kia', status: 'In Stock', vin: 'KM8J33A41GU123456', daysInStock: 20 };
  records.vehicles.push(vehicle);
  assert.equal((await register('K-PENDING')).status, 201);
  const pending = await request('/inventory/vehicles?status=Deal%20Pending');
  assert.deepEqual(pending.body.data.map(row => row.stockNumber), ['K-PENDING']);
  assert.equal(pending.body.data[0].status, 'Deal Pending');
  const stock = await request('/inventory/vehicles');
  assert.deepEqual(stock.body.data.map(row => row.stockNumber), ['S1']);
  assert.equal((await request('/inventory/vehicles/K-PENDING')).body.data.status, 'Deal Pending');
  assert.equal(vehicle.status, 'In Stock');
});

test('a calendar day uses Melbourne midnight, including the DST transition', () => {
  const { periodWindow } = require('../lib/pulse');
  assert.deepEqual(periodWindow('today', new Date('2026-10-04T01:00:00Z')), {
    from: '2026-10-03T14:00:00.000Z', to: '2026-10-04T13:00:00.000Z',
  });
});
test('showroom booking retries return the original appointment and a cancellation permits rebooking', async t => {
  const { request, records } = await api(t);
  const lead = records.leads[0];
  const booking = { dealership: lead.dealership_name, leadId: String(lead._id), prospectName: 'Sample Customer',
    vehicle: 'Hyundai Venue', consultantName: 'Test Consultant', type: 'Test Drive', when: '2026-12-01T03:00:00.000Z', duration: 60 };
  const post = () => request('/appointments', { method: 'POST', body: JSON.stringify(booking) });
  const responses = await Promise.all([post(), post(), post()]);
  assert.deepEqual(responses.map(result => result.status).sort(), [200, 200, 201]);
  assert.equal(new Set(responses.map(result => result.body.data._id)).size, 1);
  assert.equal(records.appointments.length, 1);
  records.appointments[0].status = 'Cancelled';
  const rebooked = await post();
  assert.equal(rebooked.status, 201, rebooked.body.error);
  assert.notEqual(rebooked.body.data._id, responses[0].body.data._id);
  assert.equal((await post()).body.data._id, rebooked.body.data._id);
});

test('showroom calendar collapses only exact manual duplicates before paginating', async t => {
  const { request, records } = await api(t);
  const canonical = { _id: new ObjectId(), dealership: 'South Morang Hyundai', type: 'Test Drive', status: 'Booked',
    when: '2026-12-01T03:00:00.000Z', prospectName: 'Sample Customer', consultantName: 'Test Consultant', vehicle: 'Hyundai Venue', duration: 60,
    createdAt: '2026-11-29T00:00:00.000Z' };
  records.appointments = [canonical,
    { ...canonical, _id: new ObjectId(), leadId: '', notes: '', createdAt: '2026-11-30T00:00:00.000Z' },
    { ...canonical, _id: new ObjectId(), notes: 'Use a different vehicle from used stock' },
    { ...canonical, _id: new ObjectId(), leadId: String(new ObjectId()) },
    { ...canonical, _id: new ObjectId(), virtualyard: { id: '1001' } },
    { ...canonical, _id: new ObjectId(), virtualyard: { id: '1002' } },
    { ...canonical, _id: new ObjectId(), dealership: 'South Morang Kia' },
    { ...canonical, _id: new ObjectId(), dealership: 'Booran Cheltenham' },
  ];
  const first = await request('/appointments?date=2026-12-01&limit=2');
  assert.equal(first.status, 200, first.body.error);
  assert.equal(first.body.pagination.total, 6);
  assert.equal(first.body.pagination.totalPages, 3);
  const full = await request('/appointments?date=2026-12-01');
  const ids = full.body.data.map(row => row._id);
  assert.ok(ids.includes(String(canonical._id)));
  assert.ok(!ids.includes(String(records.appointments[1]._id)));
  assert.ok(!ids.includes(String(records.appointments.at(-1)._id)));
  assert.deepEqual(full.body.data.filter(row => row.virtualyard).map(row => row.virtualyard.id).sort(), ['1001', '1002']);
});

test('HTTP appointments validate dates, types, durations and linked dealership', async (t) => {
  const { request, records } = await api(t);
  const booking = { leadId: String(records.leads[0]._id), dealership: 'BYD South Morang', prospectName: 'Alice', when: '2026-10-20T01:30:00.000Z', duration: 45, type: 'Test Drive' };
  assert.equal((await request('/appointments', { method: 'POST', body: JSON.stringify(booking) })).status, 201);
  for (const change of [{ when: '2026-02-30T01:30:00.000Z' }, { duration: '45' }, { prospectName: {} }, { type: 'Anything' }, { dealership: 'South Morang Kia' }]) {
    assert.equal((await request('/appointments', { method: 'POST', body: JSON.stringify({ ...booking, ...change }) })).status, 400);
  }
  assert.equal((await request('/appointments?from=2026-10-21&to=2026-10-20')).status, 400);
  assert.equal((await request('/appointments?from=2026-02-30')).status, 400);
  assert.equal((await request('/appointments?from=October%2020')).status, 400);
  const result = await request('/appointments?from=2026-10-20T00:00:00Z&to=2026-10-21T00:00:00Z&type=Test%20Drive');
  assert.equal(result.body.pagination.total, 1);
  const id = records.actionitems[0]._id;
  assert.equal((await request(`/inventory/action-items/${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'in_progress' }) })).status, 200);
  assert.equal(records.actionitems[0].resolvedAt, undefined);
});

test('HTTP cleared lead details stay cleared and empty action changes cannot resolve a record', async (t) => {
  const { request, records } = await api(t);
  const lead = records.leads[0];
  lead.testDrive = { confirmed: true };
  lead.tradeIn = { make: 'Legacy car' };
  let result = await request(`/leads/${lead._id}`, { method: 'PATCH', body: JSON.stringify({ testDrive: null, tradeIn: null }) });
  assert.equal(result.status, 200);
  assert.equal(result.body.data.testDrive, null);
  assert.equal(result.body.data.tradeIn, null);
  result = await request(`/leads/${lead._id}`);
  assert.equal(result.body.data.testDrive, null);
  assert.equal((await request(`/inventory/action-items/${records.actionitems[0]._id}`, { method: 'PATCH', body: '{}' })).status, 400);
  assert.equal(records.actionitems[0].status, 'open');
});

test('HTTP malformed stored sessions are rejected as expired rather than causing a service outage', async (t) => {
  const { request, records, user } = await api(t);
  records.sessions[0].userId = String(user._id);
  assert.equal((await request('/auth/me')).status, 200, 'legacy string user IDs remain valid');
  records.sessions[0].userId = 'broken-id';
  const result = await request('/auth/me');
  assert.equal(result.status, 401);
  assert.equal(result.headers.get('set-cookie'), null);
});

test('HTTP late expired-session responses cannot erase a newer login cookie', async (t) => {
  const { request, records, hooks } = await api(t);
  records.sessions[0].expiresAt = new Date(0);
  let release, started;
  const reached = new Promise((resolve) => { started = resolve; });
  const blocked = new Promise((resolve) => { release = resolve; });
  hooks.beforeRead = async (name) => { if (name === 'sessions') { started(); await blocked; } };
  const previous = request('/auth/me');
  await reached;
  const login = await request('/auth/login', { method: 'POST', body: JSON.stringify({ email: 'southmorang@booran.com', password: '123456' }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  release();
  const expired = await previous;
  assert.equal(expired.status, 401);
  assert.equal(expired.headers.get('set-cookie'), null);
  assert.equal((await request('/auth/me', { headers: { cookie } })).status, 200);
  const logout = await request('/auth/logout', { method: 'POST', headers: { cookie } });
  assert.match(logout.headers.get('set-cookie'), /Expires=/);
});

test('HTTP parser errors retain client status codes and no-store response headers', async (t) => {
  const { request } = await api(t);
  for (const [path, options, status] of [
    ['/leads/%E0%A4%A', {}, 400],
    ['/leads', { method: 'POST', headers: { 'content-type': 'application/json; charset=invalid' }, body: '{}' }, 415],
    ['/leads', { method: 'POST', body: '{' }, 400],
  ]) {
    const result = await request(path, options);
    assert.equal(result.status, status);
    assert.equal(result.headers.get('cache-control'), 'private, no-store');
    assert.equal(result.body.success, false);
  }
});

test('HTTP health reports each database accurately when only one is available', async (t) => {
  const { request, hooks } = await api(t);
  hooks.ping = async (key) => { if (key === 'MONGODB_URI_FLWUP') throw new Error('Database unavailable'); return { ok: 1 }; };
  const result = await request('/health', { headers: { cookie: '' } });
  assert.equal(result.status, 503);
  assert.deepEqual(result.body.databases, { flwup_crm: 'error', booran_inventory_tracker: 'connected' });
});

test('Mongo date values in lead diary entries are preserved in API responses', () => {
  const { serializeLead } = require('../lib/records');
  const date = new Date('2026-10-20T01:30:00Z');
  const result = serializeLead({ _id: new ObjectId(), diary_entries: [{ author: 'Manager', note: 'Called', date }] });
  assert.equal(result.diary_entries[0].date, date.toISOString());
});

test('HTTP CSV and FLWUP sync endpoints enforce super admin role', async (t) => {
  const { request, user } = await api(t);
  // Default user is manager -> 403
  const managerRes = await request('/inventory/sync-csv', { method: 'POST' });
  assert.equal(managerRes.status, 403);
  assert.equal(managerRes.body.success, false);

  const managerFlwupRes = await request('/leads/sync-flwup', { method: 'POST' });
  assert.equal(managerFlwupRes.status, 403);
  assert.equal(managerFlwupRes.body.success, false);
});

test('resolveRooftop correctly normalizes branch codes and filenames', () => {
  const { resolveRooftop } = require('../scripts/ingest-csv');
  assert.deepEqual(resolveRooftop('40', 'SouthMorangHyundai'), {
    rooftopId: 'southmoranghyundai',
    rooftopName: 'South Morang Hyundai',
    branchCode: '40',
    clusterId: 'cluster-hyundai-metro',
  });
  assert.deepEqual(resolveRooftop('70', 'SouthMorangKIA'), {
    rooftopId: 'southmorangkia',
    rooftopName: 'South Morang Kia',
    branchCode: '70',
    clusterId: 'cluster-hyundai-metro',
  });
});

test('customer SMS saves links, server identity and diary, and cannot duplicate a send', async (t) => {
  const providerCalls = [];
  const sms = { ...require('../lib/mobilemessage'), configured: () => true, sendSms: async (payload) => { providerCalls.push(payload); return { status: 'queued', provider_message_id: 'provider-1' }; } };
  const { request, records } = await api(t, { sms });
  const lead = records.leads[0]; lead.customer_phone = '0412 345 678';
  const media = { _id: new ObjectId(), lead_id: String(lead._id), dealership_name: lead.dealership_name, share_token: 'b'.repeat(64), status: 'ready', name: 'walkaround.mp4', content_type: 'video/mp4', size: 1000, created_at: new Date().toISOString() };
  records.message_media = [media];
  const path = `/leads/${lead._id}/messages`;
  const payload = { body: 'Your vehicle walkaround', media_ids: [String(media._id)], request_id: '12345678-1234-1234-1234-123456789abc', author: 'Forged' };
  const options = { method: 'POST', body: JSON.stringify(payload) };
  const result = await request(path, options);
  assert.equal(result.status, 201);
  assert.equal(result.body.data.status, 'queued');
  assert.equal(result.body.data.author, 'South Morang Manager');
  assert.equal(records.customer_messages[0].user_id, String(records.users[0]._id));
  assert.equal(result.body.data.phone, '+61412345678');
  assert.match(result.body.data.body, /Your vehicle walkaround\nhttps?:.*\/api\/media\/b{64}/);
  assert.equal(providerCalls.length, 1);
  assert.equal(providerCalls[0].body, result.body.data.body);
  assert.equal(lead.diary_entries.length, 1);
  const repeated = await request(path, options);
  assert.equal(repeated.body.data.id, result.body.data.id);
  assert.equal(providerCalls.length, 1);
  assert.equal((await request(path, { method: 'POST', body: JSON.stringify({ ...payload, body: 'Changed' }) })).status, 409);
  const history = await request(path);
  assert.equal(history.body.data.messages.length, 1);
  assert.equal(history.body.pagination.total, 1);
  assert.equal(history.body.data.messages[0].fingerprint, undefined);
  assert.equal(history.body.data.messages[0].provider_message_id, undefined);
});

test('messages and media enforce customer/location access and cannot attach another customer’s media', async (t) => {
  let calls = 0;
  const sms = { ...require('../lib/mobilemessage'), configured: () => true, sendSms: async () => { ++calls; return { status: 'queued' }; } };
  const { request, records } = await api(t, { sms });
  const [lead, other, forbidden] = records.leads;
  lead.customer_phone = '0412345678';
  const media = { _id: new ObjectId(), lead_id: String(other._id), dealership_name: other.dealership_name, status: 'ready' };
  records.message_media = [media];
  const payload = { body: 'Hello', request_id: '12345678-1234-1234-1234-123456789abc', media_ids: [String(media._id)] };
  assert.equal((await request(`/leads/${lead._id}/messages`, { headers: { cookie: '' } })).status, 401);
  for (const endpoint of ['messages', 'media']) {
    assert.equal((await request(`/leads/${forbidden._id}/${endpoint}`)).status, 404);
    assert.equal((await request(`/leads/${forbidden._id}/${endpoint}`, { method: 'POST', body: JSON.stringify(payload) })).status, 404);
  }
  assert.equal((await request(`/leads/${lead._id}/messages`, { method: 'POST', body: JSON.stringify(payload) })).status, 400);
  assert.equal((await request(`/leads/${lead._id}/media/${media._id}/complete`, { method: 'POST', body: '{}' })).status, 404);
  assert.equal((await request(`/leads/${lead._id}/media`)).body.data.length, 0);
  assert.equal(calls, 0);
});

test('failed and indeterminate provider responses remain in customer history without a false success', async (t) => {
  let calls = 0;
  const sms = { ...require('../lib/mobilemessage'), configured: () => true, sendSms: async () => ({ status: ++calls === 1 ? 'failed' : 'unknown', error: 'Fixture provider failure' }) };
  const { request, records } = await api(t, { sms });
  const lead = records.leads[0]; lead.customer_phone = '0412345678';
  const path = `/leads/${lead._id}/messages`;
  for (const [n, status] of [[1, 'failed'], [2, 'unknown']]) {
    const payload = { body: 'Hello', request_id: `12345678-1234-1234-1234-123456789ab${n}` };
    assert.equal((await request(path, { method: 'POST', body: JSON.stringify(payload) })).body.data.status, status);
    assert.equal((await request(path, { method: 'POST', body: JSON.stringify(payload) })).body.data.status, status);
  }
  assert.equal(calls, 2);
  assert.equal((await request(path)).body.pagination.total, 2);
  assert.equal(lead.diary_entries.length, 2);
});

test('pending send reservations prevent simultaneous customer requests from sending twice', async (t) => {
  let resolveSend, started;
  const start = new Promise((resolve) => { started = resolve; });
  let calls = 0;
  const sms = { ...require('../lib/mobilemessage'), configured: () => true, sendSms: async () => { ++calls; started(); return new Promise((resolve) => { resolveSend = resolve; }); } };
  const { request, records } = await api(t, { sms });
  const lead = records.leads[0]; lead.customer_phone = '0412345678';
  const path = `/leads/${lead._id}/messages`;
  const options = { method: 'POST', body: JSON.stringify({ body: 'Hello', request_id: '12345678-1234-1234-1234-123456789abc' }) };
  const first = request(path, options);
  await start;
  const duplicate = await request(path, options);
  assert.equal(duplicate.body.data.status, 'pending');
  resolveSend({ status: 'queued', provider_message_id: 'provider-1' });
  assert.equal((await first).body.data.status, 'queued');
  assert.equal(calls, 1);
});

test('media shares become public only after completion and do not expose storage metadata', async (t) => {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const root = require('node:os').tmpdir();
  const directory = await fs.mkdtemp(path.join(root, 'salesfloor-media-http-'));
  t.after(async () => { assert.ok(path.resolve(directory).startsWith(path.resolve(root) + path.sep)); await fs.rm(directory, { recursive: true, force: true }); });
  const storage = require('../lib/media-storage').createLocalStorage({ directory, serverless: false });
  const { request, records, baseUrl } = await api(t, { storage });
  const lead = records.leads[0];
  const created = await request(`/leads/${lead._id}/media`, { method: 'POST', body: JSON.stringify({ name: 'photo.jpg', content_type: 'image/jpeg', size: 100 }) });
  assert.equal(created.status, 201);
  const media = records.message_media[0];
  assert.equal(media.dealership_name, lead.dealership_name);
  assert.equal((await request(`/leads/${lead._id}/media`)).body.data.length, 0);
  const url = `${baseUrl}/media/${media.share_token}`;
  assert.equal((await fetch(url)).status, 404);
  const contentPath = `/leads/${lead._id}/media/${created.body.data.id}/content?offset=0`;
  const bytes = Buffer.alloc(100, 255);
  assert.equal((await request(contentPath, { method: 'PUT', body: bytes, headers: { 'content-type': 'application/octet-stream', cookie: '' } })).status, 401);
  assert.equal((await request(contentPath.replace(String(lead._id), String(records.leads[2]._id)), { method: 'PUT', body: bytes, headers: { 'content-type': 'application/octet-stream' } })).status, 404);
  assert.equal((await request(contentPath, { method: 'PUT', body: bytes, headers: { 'content-type': 'text/plain' } })).status, 415);
  const saved = await request(contentPath, { method: 'PUT', body: bytes, headers: { 'content-type': 'application/octet-stream' } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.data.next_offset, 100);
  const finished = await request(`/leads/${lead._id}/media/${created.body.data.id}/complete`, { method: 'POST', body: '{}' });
  assert.equal(finished.status, 200);
  assert.match(finished.body.data.url, /\/api\/media\/[a-f0-9]{64}$/);
  assert.equal(finished.body.data.storage_key, undefined);
  assert.equal(finished.body.data.staging_key, undefined);
  assert.equal((await request(`/leads/${lead._id}/media`)).body.data.length, 1);
  assert.equal((await request(`/leads/${lead._id}/media/${created.body.data.id}/complete`, { method: 'POST', body: '{}' })).status, 200);
  const publicRead = await fetch(url);
  assert.equal(publicRead.status, 200);
  assert.equal(publicRead.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await publicRead.arrayBuffer()), bytes);
  assert.equal(publicRead.headers.get('x-content-type-options'), 'nosniff');
  const range = await fetch(url, { headers: { Range: 'bytes=10-19' } });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-range'), 'bytes 10-19/100');
  assert.equal((await range.arrayBuffer()).byteLength, 10);
  assert.equal((await request(contentPath, { method: 'PUT', body: bytes, headers: { 'content-type': 'application/octet-stream' } })).status, 404);
  media.status = 'uploading';
  assert.equal((await fetch(url)).status, 404);
});

test('queued Sales Floor messages refresh from Mobile Message and persist delivered status', async (t) => {
  let lookups = 0;
  const sms = { configured: () => true, lookupMessage: async ({ messageId, phone }) => {
    lookups++; assert.equal(messageId, 'provider-existing'); assert.equal(phone, '+61412345678');
    return { status: 'delivered', provider_message_id: messageId, error: null };
  } };
  const { request, records } = await api(t, { sms });
  const lead = records.leads[0]; lead.customer_phone = '0412345678';
  records.customer_messages = [{ _id: 'message-existing', lead_id: String(lead._id), dealership_name: lead.dealership_name, phone: '+61412345678', status: 'queued', body: 'Test', provider_message_id: 'provider-existing', created_at: '2026-10-19T01:00:00Z' }];
  const result = await request(`/leads/${lead._id}/messages`);
  assert.equal(result.body.data.messages[0].status, 'delivered');
  assert.equal(records.customer_messages[0].status, 'delivered');
  await request(`/leads/${lead._id}/messages`);
  assert.equal(lookups, 1);
});

test('customer history includes only Sales Floor messages even when other platform data exists', async (t) => {
  let otherPlatformQueried = false;
  const { request, records, user } = await api(t, { historySources: { delivery: async () => { otherPlatformQueried = true; throw new Error('Must not be read'); }, leadCentre: async () => { otherPlatformQueried = true; throw new Error('Must not be read'); } } });
  const lead = records.leads[0]; lead.customer_phone = '+61412345678';
  records.customer_messages = [{ _id: 'salesfloor-1', lead_id: String(lead._id), dealership_name: lead.dealership_name, phone: '+61412345678', body: 'Booran text', status: 'delivered' }];
  records.messages = [{ _id: 'delivery-1', phone: '+61412345678', body: 'Delivery Centre text', status: 'delivered', site: lead.dealership_name }];
  records.conversations = [{ _id: 'thread-1', phone: '+61412345678', dealer: lead.dealership_name, messages: [{ id: 'legacy-1', text: 'Lead Centre text', sender: 'user' }] }];
  for (const role of ['manager', 'super_admin']) {
    user.role = role;
    const result = await request('/leads/' + lead._id + '/messages');
    assert.deepEqual(result.body.data.messages.map(row => row.body), ['Booran text']);
    assert.equal(result.body.data.messages[0].source, 'Sales Floor');
    assert.equal(result.body.pagination.total, 1);
  }
  assert.equal(otherPlatformQueried, false);
});

test('provider lookup failure preserves saved Sales Floor messages and the last known status', async (t) => {
  const { request, records } = await api(t, { sms: { configured: () => true, lookupMessage: async () => { throw new Error('Provider unavailable'); } } });
  const lead = records.leads[0]; lead.customer_phone = '0412345678';
  records.customer_messages = [{ _id: 'local-1', lead_id: String(lead._id), dealership_name: lead.dealership_name, body: 'Saved locally', phone: '+61412345678', status: 'queued' }];
  const result = await request('/leads/' + lead._id + '/messages');
  assert.equal(result.status, 200);
  assert.equal(result.body.data.messages[0].body, 'Saved locally');
  assert.equal(result.body.data.messages[0].status, 'queued');
  assert.match(result.body.data.history_warning, /Delivery status could not be refreshed/);
});

test('Sales Floor history pagination retains older app messages and same-phone prior lead records', async (t) => {
  const { request, records } = await api(t);
  const lead = records.leads[0]; lead.customer_phone = '0412345678';
  records.customer_messages = Array.from({ length: 25 }, (_, index) => ({ _id: `message-${index}`, lead_id: 'prior-lead-record', dealership_name: lead.dealership_name, phone: index % 2 ? '0412 345 678' : '+61412345678', body: `Text ${index}`, status: 'delivered', created_at: new Date(Date.UTC(2026, 9, 1, index)).toISOString() }));
  const first = await request(`/leads/${lead._id}/messages`);
  const older = await request(`/leads/${lead._id}/messages?page=2`);
  assert.equal(first.body.pagination.total, 25);
  assert.equal(first.body.data.messages.length, 20);
  assert.equal(older.body.data.messages.length, 5);
  assert.equal(older.body.data.messages[4].body, 'Text 0');
});

test('lead numbers can be added, edited and cleared without changing historic SMS recipients', async (t) => {
  const { request, records } = await api(t);
  const lead = records.leads[0];
  let result = await request(`/leads/${lead._id}`, { method: 'PATCH', body: JSON.stringify({ customer_phone: '0412 345 678' }) });
  assert.equal(result.status, 200);
  assert.equal(result.body.data.phone, '+61412345678');
  records.customer_messages = [{ _id: 'before-phone-edit', lead_id: String(lead._id), dealership_name: lead.dealership_name, phone: '+61412345678', body: 'Historical SMS', status: 'delivered' }];
  result = await request(`/leads/${lead._id}`, { method: 'PATCH', body: JSON.stringify({ customer_phone: '+61 499 918 523' }) });
  assert.equal(result.body.data.phone, '+61499918523');
  const history = await request(`/leads/${lead._id}/messages`);
  assert.equal(history.body.data.messages[0].phone, '+61412345678');
  assert.equal((await request(`/leads/${lead._id}`, { method: 'PATCH', body: JSON.stringify({ customer_phone: 'not-a-number' }) })).status, 400);
  assert.equal(lead.customer_phone, '+61499918523');
  assert.equal((await request(`/leads/${records.leads[2]._id}`, { method: 'PATCH', body: JSON.stringify({ customer_phone: '0412345678' }) })).status, 404);
  result = await request(`/leads/${lead._id}`, { method: 'PATCH', body: JSON.stringify({ customer_phone: '' }) });
  assert.equal(result.body.data.phone, '');
});

test('existing MongoDB media retains its viewer and bounded ranges while new chunk writes are rejected', async (t) => {
  const { createMediaStorage } = require('../lib/mongo-media-storage');
  const chunks = {};
  const { createLocalStorage } = require('../lib/media-storage');
  const storage = createMediaStorage(async () => fixtureDb(chunks), { localStorage: createLocalStorage({ serverless: true }) });
  const { request, records, baseUrl } = await api(t, { storage });
  const lead = records.leads[0];
  const length = 2 * 1024 * 1024;
  const bytes = Buffer.alloc(length + 10, 255); bytes[0] = 0; bytes[length + 9] = 128;
  const prepared = await request(`/leads/${lead._id}/media`, { method: 'POST', body: JSON.stringify({ name: 'vehicle.mp4', content_type: 'video/mp4', size: bytes.length }) });
  assert.equal(prepared.status, 503);
  assert.equal(records.message_media?.length || 0, 0);
  const id = new ObjectId();
  const chunkSize = 256 * 1024;
  const media = { _id: id, lead_id: String(lead._id), dealership_name: lead.dealership_name, name: 'vehicle.mp4',
    content_type: 'video/mp4', size: bytes.length, storage_backend: 'mongodb', storage_chunk_size: chunkSize,
    status: 'ready', share_token: 'ab'.repeat(32) };
  records.message_media = [media];
  chunks.message_media_chunks = Array.from({ length: Math.ceil(bytes.length / chunkSize) }, (_, index) => ({
    _id: `${id}:${index}`, index, size: Math.min(chunkSize, bytes.length - index * chunkSize), data: bytes.subarray(index * chunkSize, (index + 1) * chunkSize),
  }));
  const contentPath = `/leads/${lead._id}/media/${id}/content`;
  const url = `${baseUrl}/media/${media.share_token}`;
  const viewer = await fetch(url);
  assert.equal(viewer.status, 200);
  const html = await viewer.text();
  assert.match(html, /<video controls/);
  assert.match(html, /Booran Sales Floor/);
  assert.ok(viewer.headers.get('content-security-policy').includes('frame-ancestors'));
  const binary = await fetch(url + '/content');
  assert.equal(binary.status, 206);
  assert.equal((await binary.arrayBuffer()).byteLength, length);
  const range = await fetch(url + '/content', { headers: { Range: `bytes=${length - 2}-${length + 9}` } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(length - 2));
  assert.equal((await fetch(url + '/content', { headers: { Range: `bytes=${bytes.length}-` } })).status, 416);
  media.status = 'uploading';
  assert.equal((await request(contentPath + '?offset=0', { method: 'PUT', body: bytes.subarray(0, chunkSize), headers: { 'content-type': 'application/octet-stream' } })).status, 503);
  assert.equal(chunks.message_media_chunks.length, Math.ceil(bytes.length / chunkSize));
});

test('inventory insight reconciliation deduplicates paid Nextgate aliases, persists audit signals and obeys current lead and cost scope', async t => {
  const { refreshInventoryInsights, holdingCost } = require('../lib/inventory-insights');
  const { request, records, user } = await api(t);
  const now = new Date('2026-11-17T01:00:00Z'), site = 'South Morang Hyundai';
  const unit = { _id: new ObjectId(), stockNumber: 'UNIT-1', vin: 'KMHCT41DMCU012345', rooftopName: site, vehicleCost: 36500,
    advertisedPrice: 40000, dateInStock: '2026-10-18T01:00:00Z', daysInStock: 30, category: 'Used', status: 'In Stock' };
  records.vehicles = [unit];
  const source = { seller_id: 'seller', lead_id: 'one', channel: 'carsales', stock_number: 'UNIT-1', lead_type: 'Web enquiry', created_at: '2026-11-16T01:00:00Z', synced_at: now };
  const customer = { _id: new ObjectId(), customer_name: 'Linked customer', dealership_name: site, status: 'following_up', owner_id: String(user._id), nexgate: source,
    diary_entries: [{ author: user.name, author_role: 'sales_consultant', date: '2026-11-16T01:00:00Z', note: 'Ready to buy' }] };
  const duplicate = { _id: new ObjectId(), merged_into: String(customer._id), dealership_name: site, status: 'following_up', nexgate: { ...source }, source_refs: [{ nexgate: { ...source } }] };
  const closed = { _id: new ObjectId(), dealership_name: site, status: 'lost', nexgate: { ...source, lead_id: 'two', channel: 'Drive' } };
  const foreign = { _id: new ObjectId(), dealership_name: 'Booran Cheltenham', status: 'following_up', nexgate: { ...source, lead_id: 'foreign' } };
  const free = { _id: new ObjectId(), dealership_name: site, status: 'lost', nexgate: { ...source, lead_id: 'free', channel: 'Call connect' } };
  records.leads = [customer, duplicate, closed, foreign, free];
  records.customer_messages = [{ _id: 'out', lead_id: String(customer._id), status: 'sent', provider_message_id: 'sent', created_at: '2026-11-16T01:00:00Z' },
    { _id: 'reply', lead_id: String(customer._id), direction: 'inbound', status: 'received', original_message_id: 'sent', created_at: '2026-11-16T02:00:00Z' }];
  const db = fixtureDb(records);
  const result = await refreshInventoryInsights(db, db, now);
  assert.equal(result.paidLeads, 3); assert.equal(result.matchedPaid, 2); assert.equal(result.unmatchedPaid, 1); assert.equal(result.assessed, 1);
  assert.equal(unit.holdingCostBreakdown.floorplanCost, 225); assert.equal(unit.holdingCostBreakdown.leadCharges, 130); assert.equal(unit.accumulatedHoldingCost, 355);
  assert.equal(customer.engagement_assessment.score, 6); assert.equal(duplicate.engagement_assessment, undefined);
  const audit = (await request(`/leads/${customer._id}/engagement`)).body.data;
  assert.equal(audit.assessment.signals[0].evidence.length, 2);
  let response = await request(`/inventory/vehicles/${unit._id}`);
  assert.equal(response.status, 200); assert.equal(response.body.data.holdingCostBreakdown.leadCharges, 130);
  assert.equal(response.body.data.accumulatedHoldingCost, holdingCost(unit).accumulatedHoldingCost);
  assert.equal(response.body.data.engagementSummary.buying, 1);
  response = await request(`/inventory/vehicles/${unit._id}/prospects`);
  assert.equal(response.body.pagination.total, 1); assert.equal(response.body.data[0].engagement.score, 6);
  assert.equal(response.body.data[0].engagement.signals[0].evidence, undefined, 'list rows do not carry full audit evidence');
  user.role = 'sales_consultant';
  response = await request(`/inventory/vehicles/${unit._id}`);
  assert.equal(response.body.data.holdingCostBreakdown, undefined); assert.equal(response.body.data.accumulatedHoldingCost, undefined);
  customer.owner_id = 'other-person';
  assert.equal((await request(`/inventory/vehicles/${unit._id}/prospects`)).body.pagination.total, 0);
  assert.equal((await request(`/inventory/vehicles/${unit._id}`)).body.data.engagementSummary.activeProspects, 0);
  assert.equal((await request(`/leads/${customer._id}/engagement`)).status, 404);
  records.customer_messages = []; customer.diary_entries = [{ author: 'Sales', author_role: 'sales_consultant', date: '2026-11-17T00:00:00Z', note: 'Not interested' }];
  await refreshInventoryInsights(db, db, now);
  assert.equal(customer.engagement_assessment.state, 'losing'); assert.equal(customer.engagement_history.length, 1); assert.equal(customer.engagement_history[0].score, 6);
  await refreshInventoryInsights(db, db, now); assert.equal(customer.engagement_history.length, 1, 'unchanged refreshes do not duplicate audit history');
});

function setFixtureField(record, path, value) {
  const parts = path.split('.'); let target = record;
  for (const part of parts.slice(0, -1)) target = target[part] ||= {};
  target[parts.at(-1)] = value;
}
test('paid inventory metadata backfill only enriches verified existing source references and retains staff decisions', async () => {
  const { backfillInventoryNextgate } = require('../scripts/backfill-inventory-nextgate');
  const { DEALERSHIPS } = require('../lib/nexgate-client');
  const seller = DEALERSHIPS[2][1], site = 'South Morang Hyundai';
  const ref = { seller_id: seller, customer_id: 'customer', lead_id: 'source-lead', channel: 'carsales', stock_number: 'UNIT' };
  const primary = { _id: new ObjectId(), dealership_name: site, owner_id: 'keep-owner', status: 'following_up', diary_entries: [{ note: 'Keep note' }], source_refs: [{ source: 'DealerSocket' }, { nexgate: ref }] };
  const retired = { _id: new ObjectId(), dealership_name: site, merged_into: String(primary._id), nexgate: ref };
  const free = { _id: new ObjectId(), dealership_name: site, nexgate: { ...ref, lead_id: 'free', channel: 'Call connect' } };
  const records = { leads: [primary, retired, free], vehicles: [{ _id: new ObjectId(), rooftopName: site, stockNumber: 'UNIT' }] }, raw = fixtureDb(records), calls = [];
  const crm = { collection(name) { const collection = raw.collection(name); return { ...collection,
    findOneAndUpdate: async (filter, update) => {
      const row = records.leads.find(row => equal(row._id, filter._id));
      const at = path => path.split('.').reduce((value, part) => value?.[part], row);
      if (!row || Object.entries(filter).some(([path, value]) => path !== '_id' && at(path) !== value)) return null;
      for (const [path, value] of Object.entries(update.$set)) setFixtureField(row, path, value);
      return row;
    } }; } };
  const result = await backfillInventoryNextgate({ crm, inventory: raw, request: async url => { calls.push(url); return { latestLead: { id: 'source-lead', leadCreatedDate: '2026-11-16T00:00:00Z', leadType: 'USED', item: { stockNumber: 'UNIT' } } }; } });
  assert.equal(result.candidates, 1); assert.equal(result.updatedReferences, 2); assert.equal(result.failed, 0); assert.equal(calls.length, 1);
  assert.equal(primary.source_refs[1].nexgate.lead_type, 'USED'); assert.equal(retired.nexgate.lead_type, 'USED');
  assert.equal(primary.owner_id, 'keep-owner'); assert.equal(primary.status, 'following_up'); assert.equal(primary.diary_entries[0].note, 'Keep note'); assert.equal(records.leads.length, 3);
});

test('holding-cost actions retire when margin recovers and reopen only automatic resolutions', async () => {
  const { refreshInventoryInsights } = require('../lib/inventory-insights');
  const unit = { _id: new ObjectId(), rooftopName: 'South Morang Hyundai', stockNumber: 'MARGIN', vehicleCost: 36500, potentialGross: 100, daysInStock: 30, status: 'In Stock' };
  const records = { vehicles: [unit] }, db = fixtureDb(records), now = new Date('2026-11-17T01:00:00Z');
  await refreshInventoryInsights(db, db, now); const action = records.actionitems[0]; assert.equal(action.actionType, 'WHOLESALE'); assert.equal(action.status, 'open');
  unit.potentialGross = 10000; await refreshInventoryInsights(db, db, now); assert.equal(action.status, 'resolved'); assert.equal(action.auto_resolved, true);
  unit.potentialGross = 100; await refreshInventoryInsights(db, db, now); assert.equal(action.status, 'open'); assert.equal(action.auto_resolved, false);
  action.status = 'resolved'; await refreshInventoryInsights(db, db, now); assert.equal(action.status, 'resolved', 'manual resolutions stay resolved');
  action.status = 'in_progress'; unit.potentialGross = 10000; await refreshInventoryInsights(db, db, now); assert.equal(action.status, 'in_progress', 'work already under way stays with the manager');
});

test('historical closed enquiries still accrue cost but do not attach an active merged customer to the old vehicle', async () => {
  const { refreshInventoryInsights } = require('../lib/inventory-insights');
  const site = 'South Morang Hyundai', old = { _id: new ObjectId(), rooftopName: site, stockNumber: 'OLD', vehicleCost: 10000, daysInStock: 30 }, current = { ...old, _id: new ObjectId(), stockNumber: 'CURRENT' };
  const customer = { _id: new ObjectId(), dealership_name: site, status: 'following_up', nexgate: { seller_id: 'seller', lead_id: 'now', channel: 'carsales', stock_number: 'CURRENT', stage: 'Contacted' },
    source_refs: [{ nexgate: { seller_id: 'seller', lead_id: 'old', channel: 'carsales', stock_number: 'OLD', stage: 'Sold' } }] };
  const records = { vehicles: [old, current], leads: [customer], deals: [{ lead_id: String(customer._id), stock_key: String(old._id), status: 'completed', completed_at: '2026-11-15T00:00:00Z' }] }, db = fixtureDb(records);
  await refreshInventoryInsights(db, db, new Date('2026-11-17T01:00:00Z'));
  assert.equal(old.holdingCostBreakdown.carsalesLeads, 1); assert.equal(current.holdingCostBreakdown.carsalesLeads, 1);
  assert.deepEqual(customer.engagement_assessment.linkedVehicles, [String(current._id)]);
});

test('fleet reconciliation reads histories only for active matched prospects, not the historical billing population', async () => {
  const { refreshInventoryInsights } = require('../lib/inventory-insights');
  const site = 'South Morang Hyundai', unit = { _id: new ObjectId(), rooftopName: site, stockNumber: 'MATCHED', vehicleCost: 10000, daysInStock: 30 };
  const active = { _id: new ObjectId(), dealership_name: site, status: 'following_up', nexgate: { seller_id: 'seller', lead_id: 'active', channel: 'carsales', stock_number: 'MATCHED', stage: 'Contacted' } };
  const old = Array.from({ length: 140 }, (_, i) => ({ _id: new ObjectId(), dealership_name: site, status: 'lost', nexgate: { seller_id: 'seller', lead_id: 'old-' + i, channel: 'carsales', stock_number: 'GONE-' + i } }));
  const records = { leads: [...old, active], vehicles: [unit] }, raw = fixtureDb(records), historyIds = [], messageIds = [];
  const db = { collection(name) { const col = raw.collection(name); return { ...col, find(query, options) {
    if (name === 'leads' && options?.projection?.diary_entries) historyIds.push(...query._id.$in.map(String));
    if (name === 'customer_messages') messageIds.push(...query.lead_id.$in);
    return col.find(query, options);
  } }; } };
  const result = await refreshInventoryInsights(db, db, new Date('2026-11-17T01:00:00Z'));
  assert.equal(result.paidLeads, 141); assert.equal(result.matchedPaid, 1); assert.equal(result.assessed, 1);
  assert.deepEqual(historyIds, [String(active._id)]); assert.deepEqual(messageIds, [String(active._id)]);
});

test('unsent videos can be deleted and sent videos reject deletion with 400', async (t) => {
  const { request, records, user } = await api(t);
  const lead = records.leads[0];
  const unsentMediaId = new ObjectId();
  const sentMediaId = new ObjectId();
  records.message_media = [
    { _id: unsentMediaId, lead_id: String(lead._id), dealership_name: lead.dealership_name, name: 'unsent.mp4', content_type: 'video/mp4', size: 100, status: 'ready', visibility: 'public', share_token: '1'.repeat(64) },
    { _id: sentMediaId, lead_id: String(lead._id), dealership_name: lead.dealership_name, name: 'sent.mp4', content_type: 'video/mp4', size: 100, status: 'ready', visibility: 'public', share_token: '2'.repeat(64) },
  ];
  records.customer_messages = [
    { _id: 'msg-1', lead_id: String(lead._id), dealership_name: lead.dealership_name, status: 'sent', attachments: [{ id: String(sentMediaId), content_type: 'video/mp4' }] },
  ];

  // Media list returns sent boolean
  const listRes = await request(`/leads/${lead._id}/media`);
  assert.equal(listRes.status, 200);
  const unsentItem = listRes.body.data.find(m => m.id === String(unsentMediaId));
  const sentItem = listRes.body.data.find(m => m.id === String(sentMediaId));
  assert.equal(unsentItem.sent, false);
  assert.equal(sentItem.sent, true);

  // Deleting sent video fails with 400
  const deleteSentRes = await request(`/leads/${lead._id}/media/${sentMediaId}`, { method: 'DELETE' });
  assert.equal(deleteSentRes.status, 400);

  // Deleting unsent video succeeds with 200
  const deleteUnsentRes = await request(`/leads/${lead._id}/media/${unsentMediaId}`, { method: 'DELETE' });
  assert.equal(deleteUnsentRes.status, 200, deleteUnsentRes.body?.error);
  assert.equal(records.message_media.find(m => String(m._id) === String(unsentMediaId)), undefined);
});

test('posting a note with completeAction: true completes open next_action and open sales_tasks', async (t) => {
  const { request, records, user } = await api(t);
  const lead = records.leads[0];
  lead.next_action = { title: 'Call client', due_at: '2026-11-20T10:00:00Z', status: 'open' };
  const task = { _id: new ObjectId(), lead_id: String(lead._id), dealership: lead.dealership_name, title: 'Call client', status: 'open' };
  records.sales_tasks = [task];

  const post = (body) => request(`/leads/${lead._id}/notes`, { method: 'POST', body: JSON.stringify(body) });

  // Normal note without completeAction leaves action open
  let res = await post({ note: 'First regular note', requestId: '00000000-0000-0000-0000-000000000001' });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.next_action?.status, 'open');
  assert.equal(records.sales_tasks[0].status, 'open');

  // Note with completeAction: true completes both next_action and sales_tasks
  res = await post({ note: 'Spoke with client, action complete', completeAction: true, requestId: '00000000-0000-0000-0000-000000000002' });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.next_action?.status, 'completed');
  assert.equal(records.sales_tasks[0].status, 'completed');
  assert.ok(records.sales_tasks[0].completed_at);
});

test('approved loss clears next_action, follow-up fields, completes tasks and cancels appointments', async (t) => {
  const { request, records } = await api(t);
  const lead = records.leads[0];
  lead.status = 'following_up';
  lead.next_action = { title: 'Follow up', due_at: '2026-11-25T10:00:00Z', status: 'open' };
  lead.first_followup_due_at = '2026-11-20T10:00:00Z';
  lead.followup_days = [1, 3, 5];
  lead.loss_review = { id: 'loss-fixture-1', reason: 'Customer bought elsewhere', status: 'pending' };
  const task = { _id: new ObjectId(), lead_id: String(lead._id), dealership: lead.dealership_name, status: 'open' };
  const appt = { _id: new ObjectId(), leadId: String(lead._id), dealership: lead.dealership_name, status: 'Confirmed' };
  records.sales_tasks = [task];
  records.appointments = [appt];

  const res = await request(`/leads/${lead._id}/loss-review`, {
    method: 'POST',
    body: JSON.stringify({ reviewId: 'loss-fixture-1', action: 'approve' }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.status, 'lost');
  assert.equal(res.body.data.next_action, null);
  assert.equal(res.body.data.first_followup_due_at, null);
  assert.deepEqual(res.body.data.followup_days, []);
  assert.equal(records.sales_tasks[0].status, 'completed');
  assert.equal(records.appointments[0].status, 'Cancelled');
});


test('weekly and monthly Pulse exports use the selected period and enforce location and manager scope',async t=>{
 const {records,user,baseUrl,token}=await api(t),at='2026-01-05T01:00:00Z';
 Object.assign(records.leads[0],{created_at:at,owner_id:String(user._id)});records.leads[2].created_at=at;
 const videoId=new ObjectId(),lead=records.leads[0];
 records.message_media=[{_id:videoId,lead_id:String(lead._id),dealership_name:lead.dealership_name,created_at:at,status:'ready',content_type:'video/mp4',user_id:String(user._id)}];
 records.customer_messages=[{_id:new ObjectId(),lead_id:String(lead._id),dealership_name:lead.dealership_name,created_at:'2026-01-08T01:00:00Z',status:'sent',user_id:String(user._id),attachments:[{id:String(videoId),content_type:'video/mp4'}]}];
 records.media_events=[{media_id:String(videoId),event:'view',created_at:'2026-01-09T01:00:00Z'}];
 const get=async query=>{const res=await fetch(baseUrl+'/daily-traffic/pdf?format=html&'+query,{headers:{cookie:`booran_session=${token}`}});return {status:res.status,html:await res.text()};};
 let res=await get('period=week&date=2026-01-07&rooftop=BYD%20South%20Morang');assert.equal(res.status,200,res.html);
 assert.match(res.html,/Weekly New Enquiry KPI Tracking/);assert.match(res.html,/5 Jan 2026 - 11 Jan 2026/);assert.doesNotMatch(res.html,/Carol|Cheltenham|South Morang Hyundai/);assert.match(res.html,/100% coverage/);assert.match(res.html,/100% play rate/);
 records.leads.push(
  {_id:new ObjectId(),dealership_name:lead.dealership_name,createdAt:new Date('2026-01-30T00:00:00Z')},
  {_id:new ObjectId(),dealership_name:lead.dealership_name,source_created_at:new Date('2026-01-31T12:59:59.999Z')},
  {_id:new ObjectId(),dealership_name:lead.dealership_name,createdAt:new Date('2026-01-29T00:00:00Z'),source_created_at:'2025-12-28T00:00:00Z'},
  {_id:new ObjectId(),dealership_name:lead.dealership_name,createdAt:new Date('2026-01-31T13:00:00Z')},
 );
 records.message_media[0].created_at='2025-12-31T00:00:00Z';
 res=await get('period=month&date=2026-01-07&rooftop=BYD%20South%20Morang');assert.equal(res.status,200);assert.match(res.html,/1 Jan 2026 - 31 Jan 2026/);
 assert.match(res.html,/<span>NEW LEADS<\/span><b>3<\/b>/);
 assert.match(res.html,/<span>VIDEOS SENT<\/span><b>1<\/b><small>0 recorded<\/small>/);
 assert.match(res.html,/100% play rate/);
 assert.equal((await get('period=week&date=2026-01-07&rooftop=Booran%20Cheltenham')).status,403);
 assert.equal((await get('period=year&date=2026-01-07')).status,400);assert.equal((await get('period=week&date=2026-02-31')).status,400);
 user.role='sales_consultant';assert.equal((await get('period=week&date=2026-01-07')).status,403);assert.equal((await get('period=month&date=2026-01-07')).status,403);
});

test('after-hours Call Connect leads roll into next-day new customers and enter the assignee diary once', async t => {
  const { request, records } = await api(t);
  const site = 'South Morang Hyundai';
  const rep = { _id: new ObjectId(), name: 'Evening assignee', active: true, role: 'sales_consultant', site };
  records.users.push(rep);
  const template = { dealership_name: site, status: 'new_lead', source: 'Nextgate', nexgate: { channel: 'Call connect' } };
  const early = { ...template, _id: new ObjectId(), created_at: '2026-11-20T07:14:59.999Z' };
  const late = { ...template, _id: new ObjectId(), source_created_at: new Date('2026-11-20T07:15:00.000Z') };
  const assignedAt = '2026-11-20T10:00:00.000Z';
  const assigned = { ...template, _id: new ObjectId(), created_at: '2026-11-20T08:00:00.000Z', owner_id: String(rep._id),
    owner_name: rep.name, assigned_at: new Date(assignedAt),
    diary_entries: [{ kind: 'assignment', assignee_id: String(rep._id), date: assignedAt }] };
  records.leads.push(early, late, assigned);
  const traffic = (path, date) => request(`/daily-traffic${path}?date=${date}&rooftop=${encodeURIComponent(site)}`);

  const evening = await traffic('/customers', '2026-11-20');
  assert.equal(evening.status, 200, evening.body.error);
  assert.deepEqual(evening.body.data.map(row => row.id), [String(early._id)]);
  const tomorrow = await traffic('/customers', '2026-11-21');
  assert.equal(tomorrow.status, 200, tomorrow.body.error);
  const customers = new Map(tomorrow.body.data.map(row => [row.id, row]));
  assert.equal(customers.size, 2);
  assert.equal(customers.get(String(late._id)).createdToday, true);
  assert.equal(customers.get(String(late._id)).ownerId, null);
  assert.equal(customers.get(String(assigned._id)).ownerId, String(rep._id));
  const diary = await traffic('/diary', '2026-11-21');
  assert.deepEqual(diary.body.data.map(row => [row.leadId, row.memberId, row.diaryDate]), [[String(assigned._id), String(rep._id), '2026-11-21']]);
  const queue = await request(`/leads?status=new_lead&assignment=unassigned&rooftop=${encodeURIComponent(site)}`);
  assert.ok(queue.body.data.some(row => row.id === String(late._id)));
  assert.equal((await traffic('/customers', '2026-11-22')).body.pagination.total, 0);
});

test('SMHY overnight leads are withheld from manager queues and assignment until they enter the next workday', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-04T07:10:00Z') });
  const { request, records, user } = await api(t);
  const site = 'South Morang Hyundai', rooftop = encodeURIComponent(site);
  records.sessions[0].expiresAt = new Date('2026-12-07T00:00:00Z');
  const rep = { _id: new ObjectId(), name: 'Test assignee', active: true, role: 'sales_consultant', site };
  records.users.push(rep);
  const fixture = { dealership_name: site, status: 'new_lead', owner_id: null };
  const website = { ...fixture, _id: new ObjectId(), source: 'Inbound Email', created_at: '2026-12-04T06:45:00Z',
    sales_floor_received_at: new Date('2026-12-04T07:05:00Z') };
  const dealerSocket = { ...fixture, _id: new ObjectId(), source: 'DealerSocket', source_created_at: '2026-12-04T07:08:00.000Z' };
  const walkIn = { ...fixture, _id: new ObjectId(), source: 'Walk-in Showroom', created_at: '2026-12-04T07:07:00Z' };
  records.leads.push(website, dealerSocket, walkIn);
  const path = `/leads?status=new_lead&assignment=unassigned&rooftop=${rooftop}`;
  const assign = id => request(`/leads/${id}/assignment`, { method: 'PATCH', body: JSON.stringify({ assigneeId: String(rep._id), expectedOwnerId: null }) });
  const customers = day => `/daily-traffic/customers?date=${day}&rooftop=${rooftop}`;
  const ids = response => response.body.data.map(row => row.id).sort();
  assert.deepEqual(ids(await request(path)), [String(walkIn._id)]);
  assert.deepEqual(ids(await request(customers('2026-12-04'))), [String(walkIn._id)]);
  assert.equal((await assign(website._id)).status, 404);
  assert.equal(website.owner_id, null);
  const captured = await request('/leads', { method: 'POST', body: JSON.stringify({ dealership: site, source: 'Phone', name: 'Evening phone enquiry', owner_name: user.name }) });
  assert.equal(captured.status, 201, captured.body.error);
  assert.equal(captured.body.data.owner_id, null);
  const created = captured.body.data.id;

  t.mock.timers.setTime(Date.parse('2026-12-04T13:00:59.999Z'));
  assert.deepEqual(ids(await request(path)), [String(walkIn._id)]);
  assert.deepEqual(ids(await request(customers('2026-12-05'))), []);
  t.mock.timers.setTime(Date.parse('2026-12-04T13:01:00.000Z'));
  assert.deepEqual(ids(await request(path)), [String(website._id), String(dealerSocket._id), String(walkIn._id), created].sort());
  assert.deepEqual(ids(await request(customers('2026-12-05'))), [String(website._id), String(dealerSocket._id), created].sort());
  const oversight = await request(`/daily-oversight?queuePage=1&rooftop=${rooftop}`);
  assert.equal(oversight.status, 200, oversight.body.error);
  assert.equal(oversight.body.data.dailyNew.total, 3);

  assert.equal((await assign(website._id)).status, 200);
  t.mock.timers.setTime(Date.parse('2026-12-04T13:01:06Z'));
  const diary = day => request(`/daily-traffic/diary?date=${day}&member=${rep._id}&rooftop=${rooftop}`);
  assert.deepEqual((await diary('2026-12-05')).body.data.map(row => [row.leadId,row.memberId]), [[String(website._id),String(rep._id)]]);
  t.mock.timers.setTime(Date.parse('2026-12-05T14:00:00Z'));
  assert.equal((await assign(dealerSocket._id)).status, 200);
  assert.deepEqual(ids(await request(customers('2026-12-06'))), []);
  assert.deepEqual((await diary('2026-12-06')).body.data.map(row => row.leadId), [String(dealerSocket._id)]);
});

test('South Morang Cluster Pulse exports use both granted rooftops for each period', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-05T03:00:00Z') });
  const { request, records, user, token, baseUrl } = await api(t);
  user.allowedSites = ['BYD South Morang', 'South Morang Hyundai'];
  const at = '2026-12-04T00:00:00.000Z';
  records.leads = [
    { customer_name: 'BYD fixture', dealership_name: 'BYD South Morang', owner_id: String(user._id) },
    { customer_name: 'Hyundai fixture', dealership_name: 'South Morang Hyundai', owner_id: String(user._id) },
    { customer_name: 'Kia excluded fixture', dealership_name: 'South Morang Kia', owner_id: String(user._id) },
  ].map(lead => ({ ...lead, _id: new ObjectId(), status: 'new_lead', created_at: at }));
  const filters = 'rooftop=South+Morang+Cluster&date=2026-12-04';
  const headers = { cookie: 'booran_session=' + token };
  const cluster = await request('/daily-traffic?' + filters);
  assert.equal(cluster.body.data.summary.newCustomers, 2);
  const daily = await fetch(baseUrl + '/daily-traffic/pdf?format=html&period=day&' + filters, { headers });
  assert.equal(daily.status, 200);
  const dailyHtml = await daily.text();
  assert.match(dailyHtml, /<title>Daily Pulse Wrap .* South Morang Cluster/);
  assert.match(dailyHtml, /BYD fixture/);
  assert.match(dailyHtml, /Hyundai fixture/);
  assert.doesNotMatch(dailyHtml, /Kia excluded fixture/);
  for (const [period, title] of [['week', 'Weekly'], ['month', 'Monthly']]) {
    const response = await fetch(baseUrl + '/daily-traffic/pdf?format=html&period=' + period + '&' + filters, { headers });
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, new RegExp('<title>' + title + ' Pulse .* South Morang Cluster'));
    assert.match(html, /NEW LEADS<\/span><b>2<\/b>/);
  }
  user.allowedSites = ['BYD South Morang'];
  for (const period of ['day', 'week', 'month']) {
    assert.equal((await request('/daily-traffic/pdf?format=html&period=' + period + '&' + filters)).status, 403);
  }
  const ownSite = await fetch(baseUrl + '/daily-traffic/pdf?format=html&period=week&date=2026-12-04&rooftop=BYD+South+Morang', { headers });
  assert.equal(ownSite.status, 200);
  assert.match(await ownSite.text(), /NEW LEADS<\/span><b>1<\/b>/);
});

test('daily traffic summary and missing-action drills share unique workday coverage and exact scoped priority counts',async t=>{
 const {request,records,user}=await api(t),{dayKey}=require('../lib/followup-policy'),date=dayKey(),at=new Date(Date.now()-60000).toISOString();
 const lead=records.leads[0];Object.assign(lead,{owner_id:String(user._id),created_at:at,diary_entries:[{date:at,author_id:String(user._id),note:'Spoke with customer'}]});
 records.leads[1].created_at='2020-01-01T00:00:00Z';records.leads[2].created_at=at;
 const other={_id:new ObjectId(),name:'Other rep',role:'sales_consultant',active:true,site:lead.dealership_name};records.users.push(other);
 const second={...lead,_id:new ObjectId(),customer_name:'Daily second',diary_entries:[],owner_id:String(other._id),loss_review:{status:'pending'}};records.leads.push(second);
 const unassigned={...second,_id:new ObjectId(),customer_name:'Unassigned daily',owner_id:null,loss_review:undefined};records.leads.push(unassigned);
 records.lead_merge_requests=[{_id:new ObjectId(),dealership:lead.dealership_name,status:'open'}];
 records.message_media=[{_id:new ObjectId(),lead_id:String(lead._id),dealership_name:lead.dealership_name,created_at:at,status:'ready',content_type:'video/mp4',user_id:String(user._id)}];
 records.customer_messages=[1,2].map(i=>({_id:new ObjectId(),lead_id:String(lead._id),dealership_name:lead.dealership_name,created_at:at,status:'sent',user_id:String(user._id),attachments:[{content_type:'video/mp4'}]}));
 let res=await request('/daily-traffic?date='+date);assert.equal(res.status,200,res.body.error);
 const data=res.body.data;assert.equal(data.summary.newCustomers,3);assert.equal(data.summary.coverage.videosSent,1);assert.equal(data.summary.signals.videosSent,'amber');
 assert.equal(data.dailyUnassigned,1);assert.equal(data.priorities.unassigned,1);assert.equal(data.priorities.approvals.loss,1);assert.equal(data.priorities.approvals.merges,1);
 assert.equal(data._customers,undefined);assert.equal(JSON.stringify(data).includes('Carol'),false);
 res=await request('/daily-traffic/customers?date='+date);assert.equal(res.status,200,res.body.error);assert.equal(res.body.pagination.total,3);
 assert.equal(res.body.data.find(row=>row.id===String(lead._id)).coverage.videosSent,true,'the restored tracker includes completed coverage as well as missing actions');
 assert.equal(res.body.data.find(row=>row.id===String(unassigned._id)).ownerName,'Unassigned');assert.ok(!JSON.stringify(res.body).includes('Carol'));
 res=await request('/daily-traffic/customers?date='+date+'&limit=1&page=2');assert.equal(res.body.data.length,1);assert.equal(res.body.pagination.total,3);
 res=await request('/daily-traffic/actions?date='+date+'&metric=videosSent&limit=1');assert.equal(res.body.pagination.total,2);assert.equal(res.body.data.length,1);
 assert.ok(res.body.data.every(row=>row.leadId!==String(lead._id)));assert.deepEqual(res.body.data[0].missing,['videosSent']);
 res=await request('/daily-traffic/actions?date='+date+'&member='+user._id+'&metric=videosSent');assert.equal(res.body.pagination.total,0);
 const queue=await request('/daily-traffic/queue?kind=unassigned');assert.equal(queue.body.pagination.total,1);assert.equal(queue.body.data[0].lead.name,'Unassigned daily');
 records.sales_tasks=[{_id:new ObjectId(),lead_id:String(lead._id),dealership:lead.dealership_name,assignee_id:String(user._id),status:'open',due_at:at}];
 require('../lib/daily-traffic').trafficCache.clear();
 const all=(await request('/daily-traffic/actions?member='+user._id+'&metric=all')).body.data;assert.ok(all.some(row=>row.kind==='task'),'salesperson row includes overdue tasks as well as missing customer actions');
 assert.equal((await request('/daily-traffic/actions?member='+records.leads[2]._id)).status,404);
 assert.equal((await request('/daily-traffic?date=2026-02-31')).status,400);assert.equal((await request('/daily-traffic?date=2099-01-01')).status,400);
 assert.equal((await request('/daily-traffic/actions?metric=invalid')).status,400);
});

test('daily traffic enforces salesperson ownership across messages, tasks, priorities and member drilldowns',async t=>{
 const {request,records,user}=await api(t),at=new Date(Date.now()-1000).toISOString();
 user.role='sales_consultant';Object.assign(records.leads[0],{owner_id:String(user._id),created_at:at});
 const foreign={...records.leads[0],_id:new ObjectId(),owner_id:String(new ObjectId()),customer_name:'Hidden teammate'};records.leads.push(foreign);
 records.customer_messages=[{_id:new ObjectId(),lead_id:String(foreign._id),dealership_name:foreign.dealership_name,user_id:String(user._id),status:'sent',created_at:at,attachments:[{content_type:'video/mp4'}]}];
 records.sales_tasks=[{_id:new ObjectId(),lead_id:String(foreign._id),dealership:foreign.dealership_name,assignee_id:foreign.owner_id,status:'open',due_at:at}];
 let res=await request('/daily-traffic');assert.equal(res.status,200,res.body.error);assert.equal(res.body.data.members.length,1);assert.equal(res.body.data.summary.newCustomers,1);
 assert.equal(res.body.data.summary.counts.videosSent,0);assert.equal(res.body.data.summary.targets.tasksCompleted,0);assert.equal(res.body.data.priorities.unassigned,0);assert.equal(res.body.data.priorities.approvals.total,0);
 assert.ok(!JSON.stringify(res.body).includes('Hidden teammate'));
 res=await request('/daily-traffic/customers');assert.equal(res.status,200);assert.equal(res.body.pagination.total,1);assert.ok(!JSON.stringify(res.body).includes('Hidden teammate'));
 assert.equal((await request('/daily-traffic/customers?member='+foreign.owner_id)).status,404);
 assert.equal((await request('/daily-traffic/actions?member='+foreign.owner_id)).status,404);
 assert.equal((await request('/daily-traffic/queue?kind=unassigned')).status,403);
 user.role='contractor';assert.equal((await request('/daily-traffic')).status,403);assert.equal((await request('/daily-traffic/customers')).status,403);
});

test('Today SLA queues agree with Pulse while leaving the full report unloaded', async t => {
  const { request, records, user } = await api(t);
  const now = Date.now(), site = records.leads[0].dealership_name;
  const minutesAgo = value => new Date(now - value * 60000).toISOString();
  const lead = (name, extra) => ({ _id: new ObjectId(), customer_name: name, dealership_name: site,
    status: 'new_lead', created_at: minutesAgo(120), owner_id: String(user._id), ...extra });
  const overdue = lead('Needs first contact', { owner_id: null });
  const called = lead('Already called', { crm_contacts: [{ kind: 'call_attempt', at: minutesAgo(60) }] });
  const texted = lead('Already texted', {});
  const legacy = lead('Legacy contact', { first_contact_at: minutesAgo(60) });
  const automated = lead('Only automated text', {});
  const old = lead('Old opportunity', { created_at: '2020-01-01T00:00:00Z' });
  records.leads.splice(0, records.leads.length, overdue, called, texted, legacy, automated, old);
  records.customer_messages = [texted, automated].map((row, index) => ({ _id: new ObjectId(), lead_id: String(row._id),
    dealership_name: site, direction: 'outbound', status: 'delivered', created_at: minutesAgo(55),
    user_id: index ? 'trade-in-automation' : String(user._id) }));
  const today = await request('/daily-traffic/queue?kind=overdue');
  assert.equal(today.status, 200, today.body.error);
  assert.equal((records.crm_report_snapshots || []).length, 0);
  const pulse = await request('/crm/report/leads?filter=overdue');
  assert.equal(pulse.status, 200, pulse.body.error);
  const pulseSla = pulse.body.data.filter(row => row.firstResponse.breached).map(row => row.lead.name).sort();
  assert.deepEqual(today.body.data.map(row => row.lead.name).sort(), ['Needs first contact', 'Only automated text']);
  assert.deepEqual(today.body.data.map(row => row.lead.name).sort(), pulseSla);
});

test('prospect previews carry the latest three notes and the next scoped appointment in the list response', async t => {
  const { request, records, user } = await api(t);
  user.role = 'sales_consultant';
  const lead = records.leads[0], owner = String(user._id), id = String(lead._id), site = lead.dealership_name;
  const now = Date.now(), at = offset => new Date(now + offset).toISOString();
  const names = ['Old note', 'Most recent\n' + 'a'.repeat(600), 'Second', 'Third'];
  Object.assign(lead, { created_at: at(-1000), owner_id: owner, deal_id: 'LEGACY-LEAD', diary_entries: names.map((note, index) => ({
    author: 'Fixture manager', author_role: 'manager', kind: 'note', note, date: at([-800, -100, -300, -500][index]),
  })) });
  records.leads.push({ ...lead, _id: new ObjectId(), owner_id: String(new ObjectId()), customer_name: 'Teammate buyer',
    diary_entries: [{ note: 'Teammate-only note', author: 'Fixture manager', date: at(-50) }] });
  const appointment = (title, status, offset, leadId = id, dealership = site, consultant_id = owner) => ({
    _id: new ObjectId(), leadId, dealership, consultant_id, type: title, status, when: at(offset),
  });
  records.appointments = [appointment('Other rooftop', 'Booked', 1000, id, 'South Morang Kia'),
    appointment('Other consultant', 'Booked', 2000, id, site, String(new ObjectId())),
    appointment('Cancelled', 'Cancelled', 3000), appointment('Past', 'Booked', -3000),
    appointment('Later test drive', 'Booked', 300000), appointment('Incoming test drive', 'Confirmed', 60000, lead.deal_id)];

  const plain = await request('/leads');
  assert.equal(plain.status, 200, plain.body.error);
  assert.deepEqual(plain.body.data[0].diary_entries.map(note => note.note), names, 'the full diary order is preserved');
  assert.equal(plain.body.data[0].next_appointment, undefined);
  const list = await request('/leads?notesPreview=true');
  assert.deepEqual(list.body.data[0].next_appointment, { title: 'Incoming test drive', due_at: at(60000), status: 'Confirmed' });

  const date = require('../lib/followup-policy').dayKey(at(-1000));
  const result = await request(`/daily-traffic/customers?notesPreview=true&date=${date}`);
  assert.equal(result.status, 200, result.body.error);
  assert.equal(result.body.pagination.total, 1);
  const preview = result.body.data[0].notesPreview;
  assert.deepEqual(preview.diary_entries.map(note => note.note.split('\n')[0]), ['Most recent', 'Second', 'Third']);
  assert.ok(preview.diary_entries[0].note.endsWith('…') && preview.diary_entries[0].note.length <= 360);
  assert.equal(preview.diary_entries[0].author_role, 'manager');
  assert.equal(preview.next_appointment.title, 'Incoming test drive');
  assert.doesNotMatch(JSON.stringify(result.body), /Teammate-only note|Other consultant|Other rooftop/);

  const priority = await request('/crm/report/leads?filter=active&notesPreview=true');
  assert.equal(priority.status, 200, priority.body.error);
  assert.deepEqual(priority.body.data.find(row => row.lead._id === id)?.notesPreview, preview);
  assert.doesNotMatch(JSON.stringify(priority.body), /Teammate-only note/);

  lead.next_action = { title: 'Call back', status: 'open', due_at: at(90000) };
  const followingUp = await request('/leads?notesPreview=true');
  assert.equal(followingUp.body.data[0].next_appointment, undefined);
  assert.equal(followingUp.body.data[0].next_action.title, 'Call back');
});

test('daily traffic invalidates cached allocation state after an authorized assignment',async t=>{
 const {request,records,user}=await api(t),lead=records.leads[0];lead.created_at=new Date().toISOString();
 assert.equal((await request('/daily-traffic')).body.data.priorities.unassigned,1);
 const assigned=await request('/leads/'+lead._id+'/assignment',{method:'PATCH',body:JSON.stringify({assigneeId:String(user._id),expectedOwnerId:null})});
 assert.equal(assigned.status,200,assigned.body.error);
 const data=(await request('/daily-traffic')).body.data;assert.equal(data.priorities.unassigned,0);assert.equal(data.members.find(row=>row.id===String(user._id)).newCustomers,1);
});

test('managers can correct sold dates, configure lost SMS and source filters, approve loss directly, and bulk-close eligible leads', async t => {
  const { request, records, user } = await api(t);
  const lead = records.leads[0];
  const site = lead.dealership_name;
  user.site = site;

  // 1. Mark sold & correct sale/delivery date + deal number
  Object.assign(lead,{owner_id:String(user._id),customer_phone:'+61412345678',customer_email:'buyer@example.test'});
  const markSold = await request(`/leads/${lead._id}`, { method: 'PATCH', body: JSON.stringify({ status: 'sold' }) });
  assert.equal(markSold.status, 200, markSold.body.error);
  const soldMark = markSold.body.data.sold_mark;
  assert.deepEqual(soldMark, { user_id: String(user._id), name: user.name, at: markSold.body.data.sold_at });
  const corrected = await request(`/leads/${lead._id}`, {
    method: 'PATCH',
    body: JSON.stringify({ sold_at: '2026-11-14', delivery_date: '2026-11-21', deal_number: 'SM29263' }),
  });
  assert.equal(corrected.status, 200, corrected.body.error);
  assert.equal(corrected.body.data.sold_at, '2026-11-14T02:00:00.000Z');
  assert.equal(corrected.body.data.delivery_date, '2026-11-21T02:00:00.000Z');
  assert.equal(corrected.body.data.deal_number, 'SM29263');
  assert.equal(lead.stage_history.find(e => e.to === 'sold').at, '2026-11-14T02:00:00.000Z');
  assert.deepEqual(corrected.body.data.sold_mark, soldMark);
  assert.deepEqual(lead.stage_history.find(e => e.to === 'sold').sold_mark, soldMark);

  // Consultants cannot backdate sale dates even on their own lead
  lead.owner_id = String(user._id);
  user.role = 'sales_consultant';
  assert.equal((await request(`/leads/${lead._id}`, { method: 'PATCH', body: JSON.stringify({ sold_at: '2026-11-10' }) })).status, 403);
  user.role = 'manager';

  // 2. Settings endpoints for Lost Final SMS & Lead Source Filters
  const putLostSms = await request('/crm/lost-sms-settings', {
    method: 'PUT',
    body: JSON.stringify({ dealership: site, enabled: true, template: 'Thanks {first_name} from {dealership}.' }),
  });
  assert.equal(putLostSms.status, 200, putLostSms.body.error);
  const getLostSms = await request(`/crm/lost-sms-settings?rooftop=${encodeURIComponent(site)}`);
  assert.equal(getLostSms.status, 200);
  assert.equal(getLostSms.body.data.template, 'Thanks {first_name} from {dealership}.');

  const putSourceFilters = await request('/crm/lead-source-settings', {
    method: 'PUT',
    body: JSON.stringify({ dealership: site, skipDealerSocketNextgateLeads: true, skipDealerSocketWebsiteLeads: true }),
  });
  assert.equal(putSourceFilters.status, 200, putSourceFilters.body.error);
  const getSourceFilters = await request(`/crm/lead-source-settings?rooftop=${encodeURIComponent(site)}`);
  assert.equal(getSourceFilters.status, 200);
  assert.equal(getSourceFilters.body.data.skipDealerSocketWebsiteLeads, true);

  // 3. Direct manager loss approval (approveNow)
  const second = records.leads[1];
  second.dealership_name = site;
  second.status = 'following_up';
  const approveNow = await request(`/leads/${second._id}/loss-request`, {
    method: 'POST',
    body: JSON.stringify({ reason: 'Purchased elsewhere', approveNow: true, sendFinalSms: false }),
  });
  assert.equal(approveNow.status, 200, approveNow.body.error);
  assert.equal(approveNow.body.data.status, 'lost');
  assert.equal(approveNow.body.finalSms.reason, 'disabled_by_manager');

  // 4. Bulk cleanup requires assignment and complete customer details for Sold.
  const third = records.leads[2];
  third.dealership_name = site;
  third.status = 'new_lead';
  Object.assign(third,{owner_id:String(user._id),customer_phone:'+61487654321',customer_email:'other@example.test'});
  const bulk = await request('/leads/bulk-status', {
    method: 'POST',
    body: JSON.stringify({ leadIds: [String(third._id)], status: 'sold', soldAt: '2026-10-30', reason: 'Historical cleanup' }),
  });
  assert.equal(bulk.status, 200, bulk.body.error);
  assert.equal(bulk.body.data.updated.length, 1);
  assert.equal(third.status, 'sold');
  assert.equal(third.sold_at, '2026-10-30T02:00:00.000Z');
  assert.equal(third.sold_mark.name, user.name);
  assert.equal(third.sold_mark.at, third.last_activity_at);
  assert.notEqual(third.sold_mark.at, third.sold_at);
});

test('sold transitions supersede pending loss reviews and exclude sold leads from manager queues', async (t) => {
  const { request, records, user } = await api(t);
  const site = records.leads[0].dealership_name;

  // 1. Legacy already-sold lead with stale pending loss_review (e.g. SM29304 scenario)
  const staleSold = records.leads[0];
  Object.assign(staleSold, {
    status: 'sold',
    sold_at: '2026-11-24T02:00:00.000Z',
    deal_number: 'SM29304',
    owner_id: String(user._id),
    owner_name: user.name,
    loss_review: { id: 'stale-loss-1', status: 'pending', reason: 'deal', requested_by: String(user._id), requested_name: user.name, requested_at: '2026-11-25T23:14:17.386Z' },
  });
  records.sales_tasks = [{ _id: new ObjectId(), lead_id: String(staleSold._id), dealership: site, status: 'awaiting_approval', review_id: 'stale-loss-1' }];

  // Excluded from manager-approvals, daily-oversight pendingLosses, and daily-traffic priorities
  const approvals = await request(`/manager-approvals?rooftop=${encodeURIComponent(site)}`);
  assert.equal(approvals.status, 200);
  assert.equal(approvals.body.data.requests.some(r => String(r.lead._id) === String(staleSold._id)), false);

  const oversight = await request(`/daily-oversight?rooftop=${encodeURIComponent(site)}`);
  assert.equal(oversight.status, 200);
  assert.equal(oversight.body.data.losses.some(l => String(l._id) === String(staleSold._id)), false);
  assert.equal(oversight.body.data.summary.pendingLosses, 0);

  const traffic = await request(`/daily-traffic?rooftop=${encodeURIComponent(site)}`);
  assert.equal(traffic.status, 200);
  assert.equal(traffic.body.data.priorities.approvals.loss, 0);

  // Attempting to approve loss on an already-sold lead is blocked with guidance; returning clears stale loss without losing Sold status
  const approveSold = await request(`/leads/${staleSold._id}/loss-review`, {
    method: 'POST',
    body: JSON.stringify({ reviewId: 'stale-loss-1', action: 'approve', notes: 'Should not lose sale' }),
  });
  assert.equal(approveSold.status, 409);
  assert.equal(staleSold.status, 'sold');

  const clearSold = await request(`/leads/${staleSold._id}/loss-review`, {
    method: 'POST',
    body: JSON.stringify({ reviewId: 'stale-loss-1', action: 'return', notes: 'Return to Khan - Deal Done' }),
  });
  assert.equal(clearSold.status, 200, clearSold.body.error);
  assert.equal(clearSold.body.data.status, 'sold');
  assert.equal(clearSold.body.data.loss_review.status, 'cancelled');
  assert.equal(records.sales_tasks[0].status, 'completed');

  // 2. PATCH /leads/:id setting status='sold' auto-clears pending loss_review
  const second = records.leads[1];
  Object.assign(second,{customer_phone:'+61412345678',customer_email:'buyer@example.test'});
  Object.assign(second, {
    dealership_name: site,
    status: 'following_up',
    owner_id: String(user._id),
    owner_name: user.name,
    loss_review: { id: 'pending-loss-2', status: 'pending', reason: 'No response', requested_by: String(user._id), requested_name: user.name, requested_at: new Date().toISOString() },
  });
  const markSold = await request(`/leads/${second._id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'sold' }),
  });
  assert.equal(markSold.status, 200, markSold.body.error);
  assert.equal(markSold.body.data.status, 'sold');
  assert.equal(markSold.body.data.loss_review.status, 'cancelled');

  // 3. Completing a deal (PATCH /deals/:id/status) auto-clears pending loss_review
  const third = records.leads[2];
  Object.assign(third,{customer_phone:'+61487654321',customer_email:'other@example.test'});
  Object.assign(third, {
    dealership_name: site,
    status: 'following_up',
    owner_id: String(user._id),
    owner_name: user.name,
    loss_review: { id: 'pending-loss-3', status: 'pending', reason: 'Deal pending', requested_by: String(user._id), requested_name: user.name, requested_at: new Date().toISOString() },
  });
  const deal = { _id: new ObjectId(), dealership: site, lead_id: String(third._id), status: 'registered', owner_id: null };
  records.deals.push(deal);
  const completeDeal = await request(`/deals/${deal._id}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'completed' }),
  });
  assert.equal(completeDeal.status, 200, completeDeal.body.error);
  assert.equal(completeDeal.body.data.owner_id,String(user._id));
  const completionMark = completeDeal.body.data.sold_mark;
  assert.deepEqual(completionMark, { user_id: String(user._id), name: user.name, at: completeDeal.body.data.completed_at });
  assert.deepEqual(completeDeal.body.lead.sold_mark, completionMark);
  const retry = await request(`/deals/${deal._id}/status`, { method: 'PATCH', body: '{"status":"completed"}' });
  assert.deepEqual(retry.body.data.sold_mark, completionMark);
  assert.equal(third.stage_history.filter(event => event.to === 'sold').length, 1);
  assert.equal(third.status, 'sold');
  assert.equal(third.loss_review.status, 'cancelled');

  // 4. Bulk status sold auto-clears pending loss_review
  third.status = 'following_up';
  third.loss_review = { id: 'pending-loss-4', status: 'pending', reason: 'Old loss' };
  const bulk = await request('/leads/bulk-status', {
    method: 'POST',
    body: JSON.stringify({ leadIds: [String(third._id)], status: 'sold', soldAt: '2026-11-24' }),
  });
  assert.equal(bulk.status, 200, bulk.body.error);
  assert.equal(third.status, 'sold');
  assert.equal(third.loss_review.status, 'cancelled');
});
