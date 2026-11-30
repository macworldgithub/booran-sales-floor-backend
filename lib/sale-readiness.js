const {ObjectId}=require('mongodb');
const {phoneKey}=require('./phone');
const {canReceiveLeads,canAccessSite}=require('./roles');
const {fail}=require('./workflow-route');

function saleReadiness(lead){
 const missing=[];
 if(typeof lead?.owner_id!=='string'||!ObjectId.isValid(lead.owner_id))missing.push('assigned salesperson');
 const name=typeof lead?.customer_name==='string'?lead.customer_name.trim():'';
 if(!name||!/[\p{L}]/u.test(name)||/^(anonymous(?: prospect)?|unknown(?: customer)?|unassigned|customer|prospect|n\/?a|tbd|not provided)$/i.test(name))missing.push('valid customer name');
 const phone=typeof lead?.customer_phone==='string'?lead.customer_phone.trim():'';
 if(!/^[+\d\s().-]+$/.test(phone)||!phoneKey(phone))missing.push('valid phone number');
 const email=typeof lead?.customer_email==='string'?lead.customer_email.trim():'';
 if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254)missing.push('valid email address');
 return {ready:missing.length===0,missing};
}

async function requireSaleReady(lead,database,session){
 const readiness=saleReadiness(lead);
 if(!readiness.ready)fail(409,'Before marking Sold, complete: '+readiness.missing.join(', ')+'.');
 const assignee=await database.collection('users').findOne({_id:new ObjectId(lead.owner_id),active:true},{session});
 if(!canReceiveLeads(assignee)||!canAccessSite(assignee,lead.dealership_name))fail(409,'Assign this customer to an active salesperson at this dealership before marking Sold.');
}

// A concurrent edit or reassignment must not invalidate the details we checked.
const saleSnapshot=lead=>Object.fromEntries(['owner_id','customer_name','customer_phone','customer_email'].map(field=>[field,lead[field]??null]));
function soldMark(user, at) {
 return { user_id: user.id, name: user.name, at };
}

module.exports={saleReadiness,requireSaleReady,saleSnapshot,soldMark};
