import { titleCase } from '@/utils/format';

/**
 * Payment modes that exist in one country only (UPI in India, M-Pesa in
 * Kenya) and the reference each mode needs. Mirrors the server's
 * utils/paymentModes.js, which refuses the rest.
 */
const LOCAL_MODES = {
  UPI: ['', 'IN', 'IND', 'INDIA'], // a company without a country is Indian
  MPESA: ['KE', 'KEN', 'KENYA'],
};

/**
 * The modes to offer a company of this country. `kept` are modes already on
 * the record (or the active filter), offered whatever the country so the
 * record still shows and saves correctly.
 */
export const paymentModesFor = (modes, country, kept = []) => {
  const c = String(country || '').trim().toUpperCase();
  return modes.filter((m) => !LOCAL_MODES[m] || LOCAL_MODES[m].includes(c) || kept.includes(m));
};

export const paymentModeLabel = (mode) => {
  if (mode === 'UPI') return 'UPI';
  if (mode === 'MPESA') return 'M-Pesa';
  return titleCase(String(mode || '').replace(/_/g, ' '));
};

/** Message when the reference is missing; a mode not listed here does not need one. */
export const REFERENCE_NEEDED = {
  UPI: 'Enter the UPI transaction ID (UTR)',
  MPESA: 'Enter the M-Pesa transaction code',
  CHEQUE: 'Enter the cheque number',
  BANK_TRANSFER: 'Enter the bank reference / UTR',
};

const REFERENCE_TEXT = {
  UPI: { label: 'UTR', placeholder: 'e.g. 412345678901' },
  MPESA: { label: 'M-Pesa transaction code', placeholder: 'e.g. SFK7X2M9QT' },
  CHEQUE: { label: 'Cheque no.', placeholder: 'e.g. 123456' },
  BANK_TRANSFER: { label: 'Bank reference / UTR', placeholder: 'e.g. HDFCN26112300418' },
};

/** Label and example of the reference box for the chosen mode. */
export const referenceText = (mode) => REFERENCE_TEXT[mode] || { label: 'Reference', placeholder: 'Optional' };
