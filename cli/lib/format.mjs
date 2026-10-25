// How `netcapture` prints sizes and long strings in its tables. Pure.

/** A byte count as the tables print it: 0, 512B, 3.4K, 12.0M, 1.2G. */
export const fmtBytes = (n) => {
  if (!n) return '0';
  const units = ['B', 'K', 'M', 'G'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)}${units[i]}`;
};

/** `s` cut to at most `n` characters, the last an ellipsis when it was cut; '' for nothing. */
export const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s || '');
