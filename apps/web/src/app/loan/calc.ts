export const properties = { takajo: "ビ・ウェル鷹匠 ザ・レジデンス", kumagawa: "ビ・ウェル久万川" };
export const initial = { property: "", price: "", down: "0", income: "", age: "", years: "35", rate: "1.3", other: "0" };
export type Field = keyof typeof initial;

export function numberOf(raw: string) {
  const value = raw.normalize("NFKC").replace(/[,\s]/g, "");
  return /^\d+(\.\d+)?$/.test(value) ? Number(value) : NaN;
}

export function simulate(form: typeof initial) {
  const errors: Partial<Record<Field, string>> = {};
  function read(key: Field, min: number, max: number, message: string, integer = false) {
    const value = numberOf(form[key]);
    if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) errors[key] = message;
    return value;
  }
  if (!Object.hasOwn(properties, form.property)) errors.property = "物件を選んでください";
  const price = read("price", 100, 10000, "100万〜1億円で入力してください");
  const down = read("down", 0, errors.price ? 10000 : price, "0円から物件価格までで入力してください");
  const income = read("income", 1, 10000, "1万〜1億円で入力してください");
  const other = read("other", 0, 1000000, "0〜100万円で入力してください");
  const age = read("age", 18, 79, "18〜79歳の整数で入力してください", true);
  const limit = errors.age ? 35 : Math.min(35, 80 - age);
  const years = read("years", 1, limit, `1〜${limit}年の整数で入力してください`, true);
  const rate = read("rate", 0, Number.MAX_VALUE, "0％以上の数値で入力してください");
  if (Object.keys(errors).length) return { errors, result: null };
  const principal = (price - down) * 10000;
  const r = rate / 1200;
  const months = years * 12;
  const monthly = Math.round(r === 0 ? principal / months : principal * (r / -Math.expm1(-months * Math.log1p(r))));
  const annual = monthly * 12;
  const ratio = (annual + other * 12) / (income * 10000) * 100;
  if (![monthly, annual, ratio].every(Number.isFinite)) {
    errors.rate = "試算結果が表示可能な範囲を超えています。金利を確認してください";
    return { errors, result: null };
  }
  return { errors, result: { principal, monthly, annual, ratio } };
}
