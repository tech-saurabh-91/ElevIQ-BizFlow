import {
  BarChart3,
  Banknote,
  FileText,
  MapPin,
  PackageCheck,
  ShieldCheck,
  ShoppingCart,
  Tags,
  Target,
  Truck,
  Undo2,
  Users,
  Wallet,
  Warehouse,
} from 'lucide-react';

/**
 * Wording of the public home page per region. The region decides the tax name,
 * the payment types, the words for a warehouse and which screenshots are shown.
 *
 * Only name things the app really does. M-Pesa is a payment mode recorded by
 * hand with its transaction code (no link to Safaricom), so never
 * promise automatic collection or matching. There is no KRA eTIMS connection
 * today, so that is not mentioned for Kenya.
 */
export const REGIONS = [
  { code: 'IN', label: 'India', phoneCode: '+91' },
  { code: 'KE', label: 'Kenya', phoneCode: '+254' },
  { code: 'OTHER', label: 'Other country', phoneCode: null },
];

const STORAGE_KEY = 'eleviq_region';
const isRegion = (code) => REGIONS.some((r) => r.code === code);

/** Region of a time zone; anything unknown gets the general wording. */
export const regionOfTimeZone = (tz) => {
  if (tz === 'Asia/Kolkata' || tz === 'Asia/Calcutta') return 'IN';
  if (tz === 'Africa/Nairobi') return 'KE';
  return 'OTHER';
};

/**
 * Region to open the page with: `?region=ke` in the link, then the visitor's
 * own earlier choice, then the time zone of the device.
 */
export const detectRegion = () => {
  try {
    const asked = (new URLSearchParams(window.location.search).get('region') || '').toUpperCase();
    if (isRegion(asked)) return asked;
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (isRegion(saved)) return saved;
  } catch {
    /* storage blocked: go by the time zone */
  }
  try {
    return regionOfTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return 'OTHER';
  }
};

export const saveRegion = (code) => {
  try {
    window.localStorage.setItem(STORAGE_KEY, code);
  } catch {
    /* storage blocked: the choice lasts for this visit */
  }
};

const WORDS = {
  IN: {
    badge: 'Made for Indian distributors & wholesalers',
    tax: 'GST',
    Tax: 'GST',
    aTaxInvoice: 'a GST invoice',
    store: 'godown',
    pay: 'cash, UPI, cheque or bank',
    credit: 'Udhaar is tracked in a diary',
    taxReport: 'GST on sales against GST on purchases, month by month, with sales and purchase registers ready to hand to your accountant or export to Excel.',
    taxFaq: {
      q: 'Are invoices GST-compliant?',
      a: 'Invoices carry GSTIN, HSN codes and the CGST/SGST or IGST split, and the GST summary report compares GST on sales with GST on purchases for each month.',
    },
    images: '/landing',
  },
  KE: {
    badge: 'Made for Kenyan distributors & wholesalers',
    tax: 'VAT',
    Tax: 'VAT',
    aTaxInvoice: 'a VAT invoice',
    store: 'warehouse',
    pay: 'cash, M-Pesa, cheque or bank',
    credit: 'Customer credit is tracked in a diary',
    taxReport: 'VAT on sales against VAT on purchases, month by month, with sales and purchase registers ready to hand to your accountant or export to Excel.',
    taxFaq: {
      q: 'Do invoices show VAT?',
      a: 'Yes. Amounts are in Kenya shillings, invoices show your KRA PIN and the VAT on each item at the rate you set (16%, or 0% for zero-rated goods), and the VAT summary report compares VAT on sales with VAT on purchases for each month.',
    },
    images: '/landing/ke',
  },
  OTHER: {
    badge: 'Made for distributors & wholesalers',
    tax: 'tax',
    Tax: 'Tax',
    aTaxInvoice: 'a tax invoice',
    store: 'warehouse',
    pay: 'cash, cheque, card or bank',
    credit: 'Customer credit is tracked in a diary',
    taxReport: 'Tax on sales against tax on purchases, month by month, with sales and purchase registers ready to hand to your accountant or export to Excel.',
    taxFaq: {
      q: 'Does it work with our currency and tax?',
      a: 'Yes. Your company is set up with your country’s currency, tax name (VAT, GST or sales tax), tax rates and financial year, and invoices and reports follow them.',
    },
    images: '/landing/ke',
  },
};

const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

const build = (region) => {
  const w = WORDS[region];
  const { tax, Tax, store } = w;
  return {
    region,
    img: (name) => `${w.images}/${name}.webp`,
    badge: w.badge,
    pageTitle: `ElevIQ BizFlow · Orders, ${tax} billing, stock & field sales app for distributors`,
    intro: `ElevIQ BizFlow puts orders, ${tax} billing, stock, collections, purchase and your field team in one app, on the phone in your salesman’s hand and the laptop on your desk.`,
    footer: `Orders, ${tax} billing, stock, collections and field sales in one app for distributors and wholesalers.`,
    highlights: [`${Tax}-ready invoices`, 'Works on any phone', 'Your data kept separate', 'Excel import & export'],

    modules: [
      { icon: ShoppingCart, title: 'Order booking', text: `Salesmen book orders at the shop with the right price list, scheme and ${tax} filled in. Big orders go for approval.` },
      { icon: FileText, title: `${Tax} invoicing`, text: `Turn an order into ${w.aTaxInvoice} in one click. Print, share or email it as a PDF with your logo.` },
      { icon: Wallet, title: 'Payments & collections', text: `Record ${w.pay} receipts against invoices. See who owes what, and since when.` },
      { icon: Undo2, title: 'Credit notes & returns', text: 'Sales returns and rate differences as credit notes, with stock and customer balance updated.' },
      { icon: Warehouse, title: `Stock & ${store}s`, text: `Live stock in every ${store}, transfers, adjustments and low-stock alerts. Batches and expiry where you need them.` },
      { icon: Truck, title: 'Van sales', text: 'Load stock on a van, sell from it on the route and settle cash at the end of the day.' },
      { icon: PackageCheck, title: 'Purchase', text: 'Purchase orders, goods receipts, supplier bills, returns and payments, all linked together.' },
      { icon: Tags, title: 'Price lists & schemes', text: 'Different rates per customer group, quantity slabs, free goods and discount limits per role.' },
      { icon: MapPin, title: 'Field force', text: 'GPS attendance, beat plans, shop visits with check-in, and expenses from the salesman’s phone.' },
      { icon: Target, title: 'Targets', text: 'Set sales and collection targets per salesman and track progress through the month.' },
      { icon: BarChart3, title: 'Reports', text: `Sales register, ${tax} summary, gross profit, receivable ageing, stock and field reports. Export to Excel.` },
      { icon: Users, title: 'Users & roles', text: 'Owner, manager, salesman, accountant and warehouse roles, each seeing only what they should.' },
    ],

    tour: [
      { key: 'dashboard', label: 'Dashboard', img: '01-dashboard', title: 'Your whole business on one screen', text: 'Sales, profit, collections, money owed both ways, stock value, orders waiting for approval or dispatch, and who is out in the field today.' },
      { key: 'orders', label: 'Orders', img: '05-order-new', title: 'Book an order in under a minute', text: `Pick the customer and products; rates, schemes, discounts and ${tax} are applied for you. The order reserves stock as soon as it is confirmed.` },
      { key: 'invoice', label: 'Invoices', img: '07-invoice-detail', title: `${Tax} invoices, ready to share`, text: 'Create the invoice from the order, print it or send it as a PDF. Payments and credit notes stay linked to it.' },
      { key: 'stock', label: 'Stock', img: '13-stock-on-hand', title: `Know exactly what is in each ${store}`, text: `Stock on hand, reserved and available, per ${store} and van, valued at average cost. Low-stock items stand out.` },
      { key: 'ageing', label: 'Receivables', img: '21-receivable-ageing', title: 'Know who owes you, and for how long', text: 'Outstanding by customer split into 0–30, 31–60, 61–90 and 90+ days, with a full ledger one click away.' },
      { key: 'field', label: 'Field visits', img: '29-visits', title: 'See your team’s day in the field', text: 'Check-ins at shops with location, what was ordered or collected at each visit, and attendance for the day.' },
      { key: 'tax', label: `${Tax} reports`, img: '22-gst-summary', title: `Month-end ${tax} without the rush`, text: w.taxReport },
    ],

    flow: [
      { icon: ShoppingCart, title: 'Order at the shop', text: 'Salesman books it on the phone' },
      { icon: ShieldCheck, title: 'Approve', text: 'Above-limit orders wait for a manager' },
      { icon: FileText, title: 'Invoice', text: `${Tax} invoice in one click` },
      { icon: Truck, title: 'Dispatch', text: `Stock leaves the ${store} or van` },
      { icon: Banknote, title: 'Collect', text: capital(w.pay) },
      { icon: BarChart3, title: 'Report', text: `Sales, profit and ${tax} update live` },
    ],

    roles: [
      { title: 'Owner', points: ['Live sales, profit and cash position', 'Who owes you and who you owe', 'Approve big orders and discounts'] },
      { title: 'Salesman', points: ['Today’s beat and shops to visit', 'Book orders and collect payments', 'Own targets, van stock and expenses'] },
      { title: 'Accountant', points: ['Invoices, receipts and credit notes', 'Supplier bills and payments', `${Tax} summary and ledgers`] },
      { title: 'Warehouse', points: ['Orders waiting for dispatch', 'Goods receipts and transfers', 'Stock checks and adjustments'] },
    ],

    pains: [
      { before: 'Orders come in on WhatsApp, calls and paper slips', after: 'Every order is booked in one place, with the right rate' },
      { before: `Stock in the register never matches the ${store}`, after: 'Stock moves by itself with every invoice and receipt' },
      { before: w.credit, after: 'Each customer’s balance and overdue days, always current' },
      { before: `Month-end ${tax} takes days of sorting bills`, after: `${Tax} summary and registers are ready any day` },
    ],

    faqs: [
      { q: 'Who is ElevIQ BizFlow for?', a: 'Distributors, wholesalers, stockists and manufacturers who sell to shops through salesmen, and want orders, billing, stock and collections in one app.' },
      { q: 'Does it work on mobile?', a: 'Yes. It runs in the browser on any phone, tablet or computer, and can be installed on Android and iPhone home screens like an app. Salesmen get a phone-friendly layout with a bottom menu.' },
      w.taxFaq,
      { q: 'Can we bring in our existing data?', a: 'Yes. Customers, products and opening stock can be imported from Excel, and our team helps you with it during setup.' },
      { q: 'Can I control what each employee sees?', a: 'Yes. Permissions are set per role, so a salesman can book orders and collect payments, the warehouse handles dispatch and stock, and only the people you choose see costs, profit or reports.' },
      { q: 'Do I need to install anything on a server?', a: 'No. ElevIQ BizFlow runs in the cloud. You sign in with your company code, email or mobile number and password.' },
      { q: 'How much does it cost?', a: 'Plans depend on the modules you need and the number of users. Book a demo and we will share pricing for your business size.' },
    ],
  };
};

const CONTENT = Object.fromEntries(REGIONS.map((r) => [r.code, build(r.code)]));

export const landingContent = (region) => CONTENT[region] || CONTENT.OTHER;
