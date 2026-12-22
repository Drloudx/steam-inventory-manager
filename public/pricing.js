/*
 * Steam 市场手续费计算（与 Steam 前端 CalculateFeeAmount 同款算法）
 * 支持浏览器 <script> 直接引入（window.SteamPricing）与 Node require。
 *
 * 规则要点（2025-12 月后 Steam 市场新规，2026-12 仍生效）：
 *   - Steam 手续费 = sellerCents × wallet_fee_percent，向下取整（部分币种改为四舍五入）
 *   - 游戏手续费 = sellerCents × publisher_fee（默认 0.10），同上
 *   - 两道手续费各自最低 wallet_fee_minimum（中国区 7 分，即 ¥0.07；美区 1 分，即 $0.01）
 *   - 买家支付 = 卖家到手 + steamFee + publisherFee
 *   - /market/sellitem/ 的 price 字段提交的是「卖家到手」的分数 —— 不是买家支付价
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SteamPricing = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 2025-12 起这 11 个币种的手续费从 floor 改为 round（见 Steam 社区市场公告）
  var ROUND_CURRENCY_IDS = new Set([8, 10, 15, 16, 18, 25, 27, 30, 36, 39, 40]);

  var CURRENCY_CODE = {
    1: 'USD', 2: 'GBP', 3: 'EUR', 4: 'CHF', 5: 'RUB', 6: 'PLN', 7: 'BRL', 8: 'JPY',
    9: 'NOK', 10: 'IDR', 11: 'MYR', 12: 'PHP', 13: 'SGD', 14: 'THB', 15: 'VND',
    16: 'KRW', 17: 'TRY', 18: 'UAH', 19: 'MXN', 20: 'CAD', 21: 'AUD', 22: 'NZD',
    23: 'CNY', 24: 'INR', 25: 'CLP', 26: 'PEN', 27: 'COP', 28: 'ZAR', 29: 'HKD',
    30: 'TWD', 31: 'SAR', 32: 'AED', 33: 'ARS', 34: 'ILS', 35: 'BYN', 36: 'KZT',
    37: 'KWD', 38: 'QAR', 39: 'CRC', 40: 'UYU', 41: 'EGP',
  };

  function isRoundCurrency(currencyId) {
    return ROUND_CURRENCY_IDS.has(Number(currencyId));
  }

  function num(v, d) {
    var n = Number(v);
    return Number.isFinite(n) ? n : d;
  }

  /**
   * 给定「卖家到手」价格（分），算手续费和买家支付。
   * 对应 Steam 前端 CalculateAmountToSendForDesiredReceivedAmount。
   * @param {number} sellerCents 卖家到手（分）
   * @param {number} publisherPct 游戏费率，如 0.10；0 表示没有游戏费
   * @param {object} wallet {currency, feePercent, feeMinimum, feeBase}
   */
  function calcFromSeller(sellerCents, publisherPct, wallet) {
    sellerCents = Math.max(0, Math.round(num(sellerCents, 0)));
    wallet = wallet || {};
    var pct = num(wallet.feePercent, 0.05);
    var minFee = num(wallet.feeMinimum, 1);
    var base = num(wallet.feeBase, 0);
    var publisherFee = num(publisherPct, 0);
    var roundFn = isRoundCurrency(wallet.currency) ? Math.round : Math.floor;

    var steamFee = Math.max(Math.floor(roundFn(sellerCents * pct + base)), minFee);
    var pubFee = publisherFee > 0 ? Math.max(Math.floor(roundFn(sellerCents * publisherFee)), minFee) : 0;

    return {
      sellerCents: sellerCents,
      steamFee: steamFee,
      publisherFee: pubFee,
      fees: steamFee + pubFee,
      buyerCents: sellerCents + steamFee + pubFee,
    };
  }

  /**
   * 给定「买家支付」价格（分），用二分找出最接近且不超过该价的卖家到手价。
   * 返回 { ok, sellerCents, buyerCents, fees, steamFee, publisherFee, exact }。
   * exact=false 说明这个买家价不可达（会落到它能到达的较低价位）。
   */
  function fromBuyer(buyerCents, publisherPct, wallet) {
    buyerCents = Math.floor(num(buyerCents, 0));
    if (!(buyerCents > 0)) return { ok: false, sellerCents: 0, buyerCents: 0, fees: 0, exact: false };

    var lo = 1, hi = buyerCents, best = 0, bestInfo = null;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      var info = calcFromSeller(mid, publisherPct, wallet);
      if (info.buyerCents <= buyerCents) { best = mid; bestInfo = info; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (!bestInfo || bestInfo.buyerCents > buyerCents) {
      return { ok: false, sellerCents: 0, buyerCents: 0, fees: 0, exact: false };
    }
    return {
      ok: true,
      sellerCents: best,
      buyerCents: bestInfo.buyerCents,
      fees: bestInfo.fees,
      steamFee: bestInfo.steamFee,
      publisherFee: bestInfo.publisherFee,
      exact: bestInfo.buyerCents === buyerCents,
    };
  }

  /**
   * 常用的「按最低在售价打折」：给买家支付的折扣价，再反推卖家到手。
   */
  function discountedBuyerCents(lowestSellCents, discountPct) {
    var base = num(lowestSellCents, 0);
    var pct = Math.max(0, Math.min(99, num(discountPct, 0)));
    return Math.max(1, Math.floor(base * (1 - pct / 100)));
  }

  return {
    ROUND_CURRENCY_IDS: ROUND_CURRENCY_IDS,
    CURRENCY_CODE: CURRENCY_CODE,
    isRoundCurrency: isRoundCurrency,
    calcFromSeller: calcFromSeller,
    fromBuyer: fromBuyer,
    discountedBuyerCents: discountedBuyerCents,
  };
});
