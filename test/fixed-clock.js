// 把测试里的「今天」固定下来：很多用例写死了 2026-12 ~ 2027-02 的日期，
// 用真实时钟跑的话，日子一过就会莫名其妙变红。由 npm test 通过 --import 预加载。
const RealDate = globalThis.Date;
const offset = RealDate.parse('2026-12-01T10:00:00Z') - RealDate.now();

globalThis.Date = class extends RealDate {
  constructor(...args) {
    if (args.length) super(...args);
    else super(RealDate.now() + offset);
  }

  static now() {
    return RealDate.now() + offset;
  }
};
