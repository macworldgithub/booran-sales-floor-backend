const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const currency = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' });
const money = cents => currency.format(cents / 100);
const localDate = date => new Date(date).toLocaleDateString('en-AU', { dateStyle: 'long', timeZone: 'Australia/Melbourne' });
const line = (label, value) => value ? `<p>${escape(label)} <b>${escape(value)}</b></p>` : '';
const join = (...values) => values.filter(Boolean).map(escape).join(' · ');
const photo = (source, alt) => `<div class="photo">${source ? `<img src="${escape(source)}" alt="${escape(alt)}">` : '<span>No photo available</span>'}</div>`;

function renderVehicleQuote(quote, images = {}) {
  const { brand, vehicle, customer, trade, deposit, inclusions } = quote;
  const name = join(vehicle.year, vehicle.make, vehicle.model);
  const tableRow = (description, amount) => `<tr><td>${description}</td><td>${amount}</td></tr>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Vehicle quote ${escape(quote.reference)}</title><style>
    @page{size:A4 portrait;margin:12mm 13mm}*{box-sizing:border-box}body{margin:0;font:10pt Arial,sans-serif;color:#162134;line-height:1.35;overflow-wrap:anywhere;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    header{display:flex;justify-content:space-between;gap:20px;border-bottom:3px solid #123660;padding-bottom:10px}header>div:last-child{text-align:right}header strong{font-size:14pt;color:#123660}h1{margin:0;font-size:22pt;line-height:1.1}p{margin:2px 0}.muted,footer{color:#495566}.customer{padding:9px 0;border-bottom:1px solid #dce4ee}
    h2{font-size:12pt;text-transform:uppercase;color:#123660;margin:15px 0 6px;break-after:avoid}.panel{display:grid;grid-template-columns:44% 1fr;border:1px solid #dce4ee;background:#f5f8fc;break-inside:avoid}.details{padding:10px 13px}.title{font-size:13pt}.photo{background:#e9eff5;display:flex;align-items:center;justify-content:center;color:#475569;min-height:118px;text-align:center;font-size:9pt}.photo img{display:block;width:100%;height:145px;object-fit:contain}.price{font-size:19pt;font-weight:bold;color:#123660;margin-top:6px}
    table{width:100%;border-collapse:collapse}thead{background:#123660;color:white}th,td{padding:5px 8px;border-bottom:1px solid #dce4ee;text-align:left}th:last-child,td:last-child{text-align:right;white-space:nowrap}tr{break-inside:avoid}tfoot{display:table-row-group;background:#e6eef9;font-weight:bold;border-top:2px solid #123660}.trade .photo img{height:98px}.trade .photo{min-height:98px}.gallery{display:grid;grid-template-columns:repeat(2,1fr);gap:6px;margin-top:6px;break-inside:avoid}.gallery img{height:83px}.gallery .photo{min-height:83px}.notes{white-space:pre-wrap}.terms{font-size:9pt;color:#364458;break-inside:avoid}ul{margin:4px 0;padding-left:16px}footer{border-top:1px solid #dce4ee;margin-top:12px;padding-top:7px;font-size:8.5pt;break-inside:avoid}
    </style></head><body>
    <header><div><strong>${escape(brand.name)}</strong>${brand.address ? `<p>${escape(brand.address)}</p>` : ''}<p class="muted">${join(brand.phone, brand.email)}</p>${brand.website ? `<p class="muted">${escape(brand.website)}</p>` : ''}</div>
    <div><h1>Vehicle quote</h1><p>Quote ref ${escape(quote.reference)}</p><p>${escape(localDate(quote.createdAt))}</p><p>Consultant ${escape(quote.consultant)}</p></div></header>
    ${customer && (customer.name || customer.phone || customer.email) ? `<p class="customer"><b>Prepared for</b> ${join(customer.name, customer.phone, customer.email)}</p>` : ''}
    <h2>Vehicle details</h2><section class="panel">${photo(images.vehicle, 'Quoted vehicle')}<div class="details"><p class="title"><b>${name}</b></p><p>${join(vehicle.variant, vehicle.transmission, vehicle.fuel)}</p>
    ${line('Colour', vehicle.colour)}${line('VIN', vehicle.vin)}${line('Registration', vehicle.rego)}${line('Category', vehicle.category)}${line('Stock', vehicle.stockNumber)}<p class="price">${money(vehicle.priceCents)}</p><p>${vehicle.driveAway ? 'Advertised drive-away price' : 'Advertised price'}</p></div></section>
    <h2>Detailed breakdown</h2><table><thead><tr><th scope="col">Description</th><th scope="col">Amount (AUD)</th></tr></thead><tbody>
    ${tableRow('Advertised vehicle price', money(vehicle.priceCents))}
    ${inclusions.map(item => tableRow(escape(item.description), item.cents ? money(item.cents) : 'Included')).join('')}
    ${trade ? tableRow('Less trade-in allowance', money(-trade.allowanceCents)) : ''}
    ${deposit?.cents ? tableRow(deposit.received ? 'Less deposit received' : 'Less proposed deposit', money(-deposit.cents)) : ''}
    </tbody><tfoot>${tableRow('Balance payable', money(quote.balanceCents))}</tfoot></table>
    ${trade ? `<h2>Trade-in vehicle</h2><section class="panel trade">${photo(images.trade?.[0], 'Trade-in vehicle')}<div class="details"><p class="title"><b>${join(trade.year, trade.make, trade.model) || 'Trade-in'}</b></p><p>${join(trade.colour, trade.transmission, trade.fuel)}</p>${line('Registration', trade.rego)}${line('VIN', trade.vin)}${line('Odometer', trade.odometer === null ? '' : `${trade.odometer.toLocaleString('en-AU')} km`)}${line('Condition', trade.condition)}${line('Allowance', money(trade.allowanceCents))}</div></section>${images.trade?.length > 1 ? `<div class="gallery">${images.trade.slice(1).map(source => photo(source, 'Additional trade-in view')).join('')}</div>` : ''}` : ''}
    ${quote.notes ? `<h2>Notes</h2><p class="notes">${escape(quote.notes)}</p>` : ''}
    <section class="terms"><h2>Terms &amp; conditions</h2><ul><li>Valid for ${quote.validDays} days from issue. Vehicle is subject to availability and prior sale.</li>
    ${trade ? '<li>Trade-in allowance is subject to inspection and final valuation.</li>' : ''}<li>Quote only. Final pricing, inclusions and any applicable on-road charges are confirmed in the sale agreement.</li>${(quote.terms || []).map(term => `<li>${escape(term)}</li>`).join('')}</ul></section>
    <footer>${join(brand.name, brand.abn && `ABN ${brand.abn}`, brand.lmct && `LMCT ${brand.lmct}`)}</footer></body></html>`;
}

module.exports = { renderVehicleQuote };
