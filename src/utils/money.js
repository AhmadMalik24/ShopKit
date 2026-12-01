export function toCents(amount) {
  const text = String(amount);
  if (!/^(0|[1-9]\d{0,5})(\.\d{1,2})?$/.test(text)) throw Object.assign(new Error('Amount must be a positive USD amount with at most two decimal places'), { status: 400 });
  const [whole, fraction = ''] = text.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (cents < 50 || cents > 9999900) throw Object.assign(new Error('Amount must be between $0.50 and $99,999'), { status: 400 });
  return cents;
}
export function withdrawalAmounts(amount) {
  const gross = toCents(amount);
  const fee = Math.round(gross * 5 / 100);
  if (gross - fee < 50) throw Object.assign(new Error('Minimum withdrawal after the 5% fee is $0.50'), { status: 400 });
  return { gross, fee, net: gross - fee };
}
