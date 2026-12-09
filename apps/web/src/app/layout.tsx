import type { Metadata } from "next";
import "./globals.css";
export const metadata: Metadata = { title: "住まいの相談 | 出典・アンケート", robots: { index: false, follow: false } };
export default function Layout({ children }: { children: React.ReactNode }) {
  return <html lang="ja"><body>{children}</body></html>;
}
