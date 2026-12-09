export const inputNotice = "額面年収・年齢・ほかの借入の毎月返済額は、お使いの端末内で試算にのみ使用します。これらの入力値をサーバーに送信したり、データベースに保存したりすることはありません。";
export const storageNotice = "「試算する」を押すたびに、選んだ物件、借入額、毎月・年間の返済額、返済負担率、試算日時を、LINEアカウントに紐づけて自動保存します。研究担当者が分析に使用し、保存期限は定めていません。ほかの借入の返済額が分かる場合、保存した結果からおおよその年収を推定できます。";
export const consentVersion = "loan-1";
export type LoanRecord = { id: string; property: string; principal: number; monthly: number; annual: number; ratio: number };
