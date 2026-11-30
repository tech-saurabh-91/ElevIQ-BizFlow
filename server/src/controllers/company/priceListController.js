import PriceList from '../../models/PriceList.js';
import Product from '../../models/Product.js';
import { BadRequestError } from '../../utils/errors.js';
import { buildCrudController } from './_crud.js';
import { autoCode, dateOrNull } from './_helpers.js';
import { dayKey, DEFAULT_TZ } from '../../services/fieldForceService.js';
import { BELOW_COST_MESSAGE, isBelowCost, listNetRate } from '../../services/priceListService.js';

/**
 * The lines of a list in its mode: a DISCOUNT list carries a % off the selling
 * price (no price), a PRICE list a fixed rate (no discount). Never above the
 * MRP, and never below cost unless the product may be sold below cost.
 */
const validateItems = async (items = [], mode = null) => {
  if (!items.length) return items;
  const ids = [...new Set(items.map((i) => String(i.product)))];
  const found = await Product.find({ _id: { $in: ids } }).select('_id name mrp sellingPrice purchasePrice avgCost allowBelowCost').lean();
  const byId = new Map(found.map((p) => [String(p._id), p]));
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length) {
    throw new BadRequestError(`Unknown product(s) in price list: ${missing.join(', ')}`, 'INVALID_REFERENCE');
  }
  const errors = [];
  const seen = new Set();
  const out = items.map((item, i) => {
    const p = byId.get(String(item.product));
    if (seen.has(String(item.product))) errors.push({ field: `items.${i}.product`, message: `${p.name} is listed twice` });
    seen.add(String(item.product));
    const line = { ...item };
    if (mode === 'DISCOUNT') {
      line.price = 0;
      line.discountPercent = Number(item.discountPercent || 0);
      if (!(line.discountPercent > 0 && line.discountPercent < 100)) {
        errors.push({ field: `items.${i}.discountPercent`, message: `${p.name}: enter a discount between 0 and 100%` });
      } else if (!(Number(p.sellingPrice) > 0)) {
        errors.push({ field: `items.${i}.discountPercent`, message: `${p.name} has no selling price to take a discount from` });
      }
    } else if (mode === 'PRICE') {
      line.discountPercent = 0;
      line.price = Number(item.price || 0);
      if (!(line.price > 0)) errors.push({ field: `items.${i}.price`, message: `${p.name}: enter a price` });
    } else {
      line.price = Number(item.price || 0);
    }
    if (Number(p.mrp) > 0 && Number(line.price) > Number(p.mrp)) {
      errors.push({ field: `items.${i}.price`, message: `${p.name}: price ${line.price} is more than the MRP ${p.mrp}` });
    }
    if ((line.price > 0 || line.discountPercent > 0) && isBelowCost(p, listNetRate(p, line))) {
      errors.push({ field: `items.${i}.${mode === 'DISCOUNT' ? 'discountPercent' : 'price'}`, message: BELOW_COST_MESSAGE(p.name) });
    }
    return line;
  });
  if (errors.length) throw new BadRequestError(errors[0].message, 'VALIDATION_ERROR', errors);
  return out;
};

// 'YYYY-MM-DD' as sent by the form, else the company-local day of a date.
const dayOf = (value, tz) => {
  if (!value) return '';
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  return dayKey(new Date(value), tz);
};

/** A price list cannot start in the past; an existing start date may stay as it is. */
const assertValidFrom = (validFrom, req, current = null) => {
  if (!validFrom) return;
  const tz = req.company?.timezone || DEFAULT_TZ;
  const day = dayOf(validFrom, tz);
  if (current && day === dayOf(current, tz)) return;
  if (day < dayKey(new Date(), tz)) {
    throw new BadRequestError('Valid from cannot be a past date', 'VALIDATION_ERROR', [
      { field: 'validFrom', message: 'Valid from cannot be a past date' },
    ]);
  }
};

const clean = async (payload, mode) => {
  const out = { ...payload };
  if ('validFrom' in out) out.validFrom = dateOrNull(out.validFrom);
  if ('validTo' in out) out.validTo = dateOrNull(out.validTo);
  if (out.items) out.items = await validateItems(out.items, mode);
  return out;
};

const crud = buildCrudController({
  Model: PriceList,
  entityType: 'PriceList',
  labelField: 'name',
  searchFields: ['name', 'code', 'description'],
  filtersSpec: {
    type: { type: 'string' },
    isActive: { type: 'bool' },
  },
  sortAllowed: ['createdAt', 'name', 'code'],
  label: 'Price list',
  beforeCreate: async (payload, req) => {
    assertValidFrom(payload.validFrom, req);
    if (!payload.pricingMode) {
      throw new BadRequestError('Choose discount based or price based', 'VALIDATION_ERROR', [{ field: 'pricingMode', message: 'Choose discount based or price based' }]);
    }
    const out = await clean(payload, payload.pricingMode);
    out.code = await autoCode(req, 'PRICELIST', 'PL', 4, PriceList);
    out.currency = req.company?.currency || 'INR';
    return out;
  },
  beforeUpdate: async (payload, req) => {
    const current = await PriceList.findById(req.params.id).select('validFrom pricingMode').lean();
    if (payload.validFrom) assertValidFrom(payload.validFrom, req, current?.validFrom);
    // The mode is fixed once chosen (an older list chooses it on its first edit).
    if (current?.pricingMode && payload.pricingMode && payload.pricingMode !== current.pricingMode) {
      throw new BadRequestError('A saved price list cannot switch between discount based and price based - make a new list', 'PRICING_MODE_LOCKED', [
        { field: 'pricingMode', message: 'Cannot be changed once saved' },
      ]);
    }
    const mode = current?.pricingMode || payload.pricingMode || null;
    if (payload.items && !mode) {
      throw new BadRequestError('Choose discount based or price based for this list', 'VALIDATION_ERROR', [{ field: 'pricingMode', message: 'Choose discount based or price based' }]);
    }
    const out = await clean(payload, mode);
    if (!current?.pricingMode && mode) out.pricingMode = mode;
    else delete out.pricingMode;
    return out;
  },
});

export const { list, get, create, update, remove } = crud;

export default crud;
