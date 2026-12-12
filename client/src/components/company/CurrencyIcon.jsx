import { Banknote, DollarSign, Euro, IndianRupee, JapaneseYen, PoundSterling } from 'lucide-react';
import { getFormatDefaults } from '@/utils/format';

/**
 * Money icon for the company's currency: ₹ for INR, $ for USD, € / £ / ¥,
 * and a plain banknote for every other currency (KES, TZS, UGX ...), so a
 * Kenyan workspace never shows a rupee sign.
 */
const BY_CODE = { INR: IndianRupee, USD: DollarSign, EUR: Euro, GBP: PoundSterling, JPY: JapaneseYen };

export const currencyIconFor = (code = getFormatDefaults().currency) => BY_CODE[code] || Banknote;

export function CurrencyIcon(props) {
  const Icon = currencyIconFor();
  return <Icon {...props} />;
}

export default CurrencyIcon;
