/**
 * Supabase 接続情報（システム内部設定・設定済み）
 *
 * このファイルはアプリに同梱して配布する接続情報です。
 * 利用者が値を入力・編集する運用はありません。
 *
 * SUPABASE_ANON_KEY はブラウザ配布前提の公開キー（publishable key）です。
 * データ保護は Row Level Security（sql/database_schema.sql で設定）が行います。
 * service_role キーは絶対にここへ置かないでください。
 */

export const SUPABASE_URL = 'https://wnwowflwfrjxebidfurq.supabase.co';
export const SUPABASE_ANON_KEY = 'sb_publishable_u4LYlUW4IY5T1OoGAQ86Eg_B1Ejq0nv';
