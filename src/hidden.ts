/**
 * Pages kept out of search engines but left on the site for visitors (decided with the owner on 20 Dec 2026, after
 * the December 2026 core update pushed the whole site down). Google judges a site as a whole, so the pages it never
 * showed anyone are taken out of its view: every single research note (hundreds of short machine-written summaries)
 * and the catalogue pages, articles and brand profiles below, which had been live for months with next to no
 * impressions. A hidden page answers with "X-Robots-Tag: noindex" and leaves the sitemap; robots.txt still allows it,
 * because a crawler has to fetch the page to see the tag. To bring a page back, delete its line.
 */
const HIDDEN = new Set<string>([
  // English
  '/blog/ashwagandha-estrogen-testosterone-libido',
  '/blog/fenugreek-dosage',
  '/blog/lemon-balm-dosage',
  '/blog/msm-dosage',
  '/blog/waking-up-at-3am-supplements',
  '/blog/what-226-supplement-plans-say-october-2026',
  '/brand/micro-ingredients',
  '/supplement/acai-berry-supplements-35982',
  '/supplement/bee-pollen-0c440',
  '/supplement/blueberry-supplements-7540e',
  '/supplement/childrens-vitamins-345ee',
  '/supplement/cranberry-supplements-ab277',
  '/supplement/electrolyte-drinks-4cb22',
  '/supplement/energy-bars-77893',
  '/supplement/garlic-extract-6d4ef',
  '/supplement/glucose-management-supplements-6aa60',
  '/supplement/goji-berry-supplements-b1444',
  '/supplement/green-superfood-powders-31f8c',
  '/supplement/heart-health-supplements-fbec7',
  '/supplement/hemp-protein-f5f9f',
  '/supplement/hmb-beta-hydroxy-beta-methylbutyrate-32807',
  '/supplement/joint-health-supplements-8263f',
  '/supplement/keto-supplements-0fa79',
  '/supplement/mixed-plant-proteins-2deea',
  '/supplement/msm-methylsulfonylmethane-28308',
  '/supplement/olive-leaf-extract-692d3',
  '/supplement/protein-powder-egg-958b8',
  '/supplement/rice-protein-5f705',
  '/supplement/stress-relief-supplements-37e69',
  '/supplement/urinary-tract-support-supplements-5a9af',
  '/supplement/vegan-supplements-64a59',
  '/supplement/weight-management-supplements-4376c',
  '/supplement/womens-health-supplements-3a4ee',
  '/supplement/zinc-citrate-87bd8',
  '/supplement/zma-zinc-magnesium-aspartate-336bd',
  // Spanish
  '/es/blog/fenugreek-dosage',
  '/es/blog/waking-up-at-3am-supplements',
  '/es/blog/what-226-supplement-plans-say-october-2026',
  '/es/brand/micro-ingredients',
  '/es/brand/spring-valley',
  '/es/supplement/acai-berry-supplements-35982',
  '/es/supplement/blueberry-supplements-7540e',
  '/es/supplement/childrens-vitamins-345ee',
  '/es/supplement/garlic-extract-6d4ef',
  '/es/supplement/heart-health-supplements-fbec7',
  '/es/supplement/hemp-protein-f5f9f',
  '/es/supplement/hmb-beta-hydroxy-beta-methylbutyrate-32807',
  '/es/supplement/joint-health-supplements-8263f',
  '/es/supplement/mens-health-supplements-ce89d',
  '/es/supplement/mixed-plant-proteins-2deea',
  '/es/supplement/msm-methylsulfonylmethane-28308',
  '/es/supplement/olive-leaf-extract-692d3',
  '/es/supplement/paleo-supplements-4c512',
  '/es/supplement/protein-powder-egg-958b8',
  '/es/supplement/sleep-aids-6794a',
  '/es/supplement/urinary-tract-support-supplements-5a9af',
  '/es/supplement/yerba-mate',
  '/es/supplement/zma-zinc-magnesium-aspartate-336bd',
]);

/** True for a site path (with its /es prefix where it has one) that search engines should not index. */
export function hiddenFromSearch(path: string): boolean {
  const p = path.length > 1 ? path.replace(/\/+$/, '') : path;
  return /^(\/es)?\/research\/./.test(p) || HIDDEN.has(p);
}
