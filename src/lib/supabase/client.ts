/**
 * Supabase 浏览器端预留入口（第二阶段启用）。
 *
 * 首版（无数据库模式）不强制安装 @supabase/supabase-js，
 * 当环境变量未配置时，应用自动使用 localStorage + URL 参数存储状态。
 *
 * 启用步骤：
 * 1. npm install @supabase/supabase-js
 * 2. 在 Vercel 环境变量中配置 NEXT_PUBLIC_SUPABASE_URL 和 NEXT_PUBLIC_SUPABASE_ANON_KEY
 * 3. 在 Supabase SQL Editor 执行 src/lib/supabase/schema.sql
 * 4. 在此文件中初始化并返回 createClient(url, anonKey)
 */

export interface SupabaseBrowserConfig {
  url: string;
  anonKey: string;
}

export function getSupabaseBrowserConfig(): SupabaseBrowserConfig | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();

  if (!url || !anonKey) {
    return null;
  }

  return { url, anonKey };
}

export function isSupabaseClientConfigured(): boolean {
  return getSupabaseBrowserConfig() !== null;
}
