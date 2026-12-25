import type { Metadata, Viewport } from "next";
import { AppShell } from "@/components/AppShell";
import { AppStateProvider } from "@/components/AppStateProvider";
import { getStocksSnapshot } from "@/lib/data/ths-adapter";
import "./globals.css";

export const metadata: Metadata = {
  title: "晴盘 · A股选股看板",
  description: "纯云端、手机端优先的 A股筛选与左右滑动对比看板，预留同花顺 API 与 Supabase 接入。",
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: "晴盘选股",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  viewportFit: "cover",
  themeColor: "#1e40af",
};

// 首屏默认动态读取环境变量模式，避免部署后切换 THS_DATA_MODE 仍命中构建期静态快照
export const dynamic = "force-dynamic";

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const initialData = await getStocksSnapshot();

  return (
    <html lang="zh-CN">
      <body>
        <AppStateProvider initialData={initialData}>
          <AppShell>{children}</AppShell>
        </AppStateProvider>
      </body>
    </html>
  );
}
