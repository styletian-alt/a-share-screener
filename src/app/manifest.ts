import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "晴盘 · A股投研平台",
    short_name: "晴盘投研",
    description: "A股四大投研、三池档案、高股息筛选、全市场雷达与新高审计",
    start_url: "/research",
    display: "standalone",
    orientation: "portrait",
    background_color: "#f3f5f8",
    theme_color: "#1e40af",
    icons: [
      {
        src: "/icon.svg",
        sizes: "any",
        type: "image/svg+xml",
        purpose: "any",
      },
    ],
  };
}
