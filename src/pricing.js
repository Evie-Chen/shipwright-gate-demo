export function seatPrice(seats, plan) {
  const rate = plan.interval === 'annual' ? annualRate(seats) : 1;
  return Math.round(plan.base * seats * rate);
}

function annualRate(seats) {
  if (seats >= 500) return 0.8;
  if (seats >= 100) return 0.9;
  return 0.95;
}
