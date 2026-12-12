/**
 * Mobile number rules per country, for forms where a visitor picks a country
 * code (the public "Request a demo" form). `digits` is the length of the
 * national number without the country code or a leading 0; `starts` is the
 * set of allowed first digits for a mobile number.
 *
 * The server keeps the same list in server/src/utils/phoneCountries.js: change both.
 */
export const PHONE_COUNTRIES = Object.freeze([
  { iso: 'IN', name: 'India', code: '+91', digits: 10, starts: '6789' },
  { iso: 'KE', name: 'Kenya', code: '+254', digits: 9, starts: '17' },
  { iso: 'TZ', name: 'Tanzania', code: '+255', digits: 9, starts: '67' },
  { iso: 'UG', name: 'Uganda', code: '+256', digits: 9, starts: '7' },
  { iso: 'RW', name: 'Rwanda', code: '+250', digits: 9, starts: '7' },
  { iso: 'ET', name: 'Ethiopia', code: '+251', digits: 9, starts: '79' },
  { iso: 'NG', name: 'Nigeria', code: '+234', digits: 10, starts: '789' },
  { iso: 'GH', name: 'Ghana', code: '+233', digits: 9, starts: '235' },
  { iso: 'ZA', name: 'South Africa', code: '+27', digits: 9, starts: '678' },
  { iso: 'AE', name: 'UAE', code: '+971', digits: 9, starts: '5' },
  { iso: 'SA', name: 'Saudi Arabia', code: '+966', digits: 9, starts: '5' },
  { iso: 'OM', name: 'Oman', code: '+968', digits: 8, starts: '79' },
  { iso: 'QA', name: 'Qatar', code: '+974', digits: 8, starts: '3567' },
  { iso: 'NP', name: 'Nepal', code: '+977', digits: 10, starts: '9' },
  { iso: 'BD', name: 'Bangladesh', code: '+880', digits: 10, starts: '1' },
  { iso: 'LK', name: 'Sri Lanka', code: '+94', digits: 9, starts: '7' },
  { iso: 'GB', name: 'United Kingdom', code: '+44', digits: 10, starts: '7' },
  { iso: 'US', name: 'USA / Canada', code: '+1', digits: 10, starts: '23456789' },
]);

export const DEFAULT_PHONE_CODE = '+91';

export const findPhoneCountry = (code) => PHONE_COUNTRIES.find((c) => c.code === code) || null;

/**
 * National digits of a mobile number typed for a country: strips spaces and
 * symbols, the country code if it was typed too, and a leading trunk 0.
 */
export const nationalDigits = (value, code) => {
  let d = String(value || '').replace(/\D/g, '');
  const cc = String(code || '').replace(/\D/g, '');
  const country = findPhoneCountry(code);
  const len = country?.digits;
  if (cc && d.startsWith(cc) && (!len || d.length === cc.length + len || d.length === cc.length + len + 1)) d = d.slice(cc.length);
  if (d.startsWith('0') && (!len || d.length === len + 1)) d = d.slice(1);
  return d;
};

/** Error message for a mobile number, or '' when it is fine for that country. */
export const mobileError = (value, code) => {
  const country = findPhoneCountry(code);
  if (!country) return 'Choose your country code';
  const d = nationalDigits(value, code);
  if (!d) return 'Enter your mobile number';
  if (d.length !== country.digits || !country.starts.includes(d[0])) {
    return `Enter a valid ${country.name} mobile number (${country.digits} digits after ${country.code})`;
  }
  return '';
};
