import PriceList from '../models/PriceList.js';

/**
 * Price lists and the cost floor.
 *
 * A product's cost is its weighted average purchase cost, else the purchase
 * price on its master (so a product never purchased but stocked with a
 * purchase price is covered too). Nothing is sold below it - by a price list,
 * a discount, a scheme or a hand-typed price - unless the product is marked
 * "Can sell below cost" (clearance). The cost itself is never told to the
 * person selling: messages only say "below cost".
 */

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;

export const costOf = (product) => Number(product?.avgCost || 0) || Number(product?.purchasePrice || 0);

/** True when `netPerBase` (price per base unit after discounts) is under cost and that is not allowed. */
export const isBelowCost = (product, netPerBase) => {
  if (!product || product.allowBelowCost) return false;
  const cost = costOf(product);
  return cost > 0 && r2(netPerBase) < r2(cost);
};

/** What a price-list line sells the product at (per base unit). */
export const listNetRate = (product, item) => {
  const base = Number(item.price) > 0 ? Number(item.price) : Number(product.sellingPrice || 0);
  return r2(base * (1 - Number(item.discountPercent || 0) / 100));
};

export const BELOW_COST_MESSAGE = (name) =>
  `${name}: this takes it below cost, which is not allowed. Mark the product "Can sell below cost" to clear stock at a loss.`;

/** Is a list usable on `date`: active and within its valid dates. */
const usable = (list, date = new Date()) => {
  if (!list || list.isActive === false) return false;
  const t = new Date(date).getTime();
  if (list.validFrom && new Date(list.validFrom).getTime() > t) return false;
  // validTo is a day: usable through the end of it.
  if (list.validTo && new Date(list.validTo).getTime() + 86_400_000 <= t) return false;
  return true;
};

/**
 * The price list a sale uses: the one asked for, else the customer's, else
 * the company default - each only while active and in its valid dates.
 */
export const effectivePriceList = async (customer, overrideId, date = new Date()) => {
  const ids = [overrideId, customer?.priceList?._id || customer?.priceList].filter(Boolean).map(String);
  for (const id of ids) {
    const list = await PriceList.findById(id).lean().catch(() => null);
    if (usable(list, date)) return list;
  }
  const fallback = await PriceList.findOne({ isDefault: true }).lean();
  return usable(fallback, date) ? fallback : null;
};

export default { costOf, isBelowCost, listNetRate, effectivePriceList, BELOW_COST_MESSAGE };
