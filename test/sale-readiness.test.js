const {test}=require('node:test'),assert=require('node:assert/strict');
const {ObjectId}=require('mongodb');
const {saleReadiness,requireSaleReady}=require('../lib/sale-readiness');
const complete={owner_id:String(new ObjectId()),customer_name:'Alex Buyer',customer_phone:'(03) 9123 4567',customer_email:'alex@example.test',dealership_name:'BYD South Morang'};
test('Sold requires a real assignment identifier, customer name, valid phone and email',()=>{
 assert.deepEqual(saleReadiness(complete),{ready:true,missing:[]});
 for(const name of ['',null,'Anonymous Prospect','Unknown','12345','Unassigned'])assert.ok(saleReadiness({...complete,customer_name:name}).missing.includes('valid customer name'));
 for(const phone of ['',null,'123','0412345678 ext invalid'])assert.ok(saleReadiness({...complete,customer_phone:phone}).missing.includes('valid phone number'));
 for(const phone of ['0412 345 678','+61 412 345 678','03 9123 4567'])assert.equal(saleReadiness({...complete,customer_phone:phone}).ready,true);
 for(const email of ['',null,'invalid','a@b'])assert.ok(saleReadiness({...complete,customer_email:email}).missing.includes('valid email address'));
 for(const owner_id of ['',null,'Unassigned'])assert.ok(saleReadiness({...complete,owner_id}).missing.includes('assigned salesperson'));
});
test('Sold rejects missing, inactive, contractor and foreign assignees, while eligible managers can receive a sale',async()=>{
 for(const account of [null,{role:'contractor',site:complete.dealership_name},{role:'sales_consultant',site:'Booran Cheltenham'}])await assert.rejects(()=>requireSaleReady(complete,{collection:()=>({findOne:async()=>account})}),/active salesperson/);
 await requireSaleReady(complete,{collection:()=>({findOne:async()=>({role:'manager',site:complete.dealership_name,allocation_only:true})})});
});
