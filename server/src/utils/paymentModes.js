import { ValidationError } from './errors.js';
import { isIndiaCountry } from '../services/identityRules.js';

/**
 * Payment modes that exist in one country only: UPI in India, M-Pesa in Kenya.
 * Every other mode is offered everywhere. Records keep whatever mode they were
 * saved with; the rule applies only when a mode is chosen.
 */
const isKenyaCountry = (country) => ['KE', 'KEN', 'KENYA'].includes(String(country || '').trim().toUpperCase());

const LOCAL_MODES = {
  UPI: { name: 'UPI', country: 'India', usedIn: isIndiaCountry },
  MPESA: { name: 'M-Pesa', country: 'Kenya', usedIn: isKenyaCountry },
};

export const isModeOfCountry = (mode, country) => !LOCAL_MODES[mode] || LOCAL_MODES[mode].usedIn(country);

/** The modes a company of this country can choose from. */
export const paymentModesFor = (modes, country) => modes.filter((m) => isModeOfCountry(m, country));

/**
 * Refuse a mode of another country. `kept` are modes already on the record
 * being edited (or on the order being billed): those may stay as they are.
 */
export const assertPaymentMode = (req, mode, { field = 'mode', kept = [] } = {}) => {
  if (!mode || kept.includes(mode) || isModeOfCountry(mode, req.company?.address?.country)) return;
  const { name, country } = LOCAL_MODES[mode];
  const message = `${name} is only available to companies in ${country}`;
  throw new ValidationError(message, [{ field, message, location: 'body' }]);
};

/** Mode as printed on receipts and reports: "BANK TRANSFER", "M-Pesa". */
export const paymentModeText = (mode) => (mode === 'MPESA' ? 'M-Pesa' : String(mode || '').replace(/_/g, ' '));

/** The non-cash modes in words: "UPI / cheque / bank", "M-Pesa / cheque / bank" or "Cheque / bank". */
export const nonCashText = (country) => {
  const local = Object.values(LOCAL_MODES).find((m) => m.usedIn(country));
  return local ? `${local.name} / cheque / bank` : 'Cheque / bank';
};
