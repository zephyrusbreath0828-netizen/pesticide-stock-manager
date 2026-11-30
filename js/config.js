/**
 * Supabase 接続設定
 *
 * Supabase ダッシュボード → Project Settings → API で次の2つを確認し、
 * それぞれの値を書き換えてください（このファイルは公開されます）。
 *
 *   SUPABASE_URL      … Project URL       例: https://abcdefghijklmnop.supabase.co
 *   SUPABASE_ANON_KEY … anon public キー   例: eyJhbGciOiJIUzI1NiIsInR5cCI6...
 *
 * anon キーは「ブラウザに配布される前提」の公開キーです。
 * データの保護は Row Level Security（database_schema.sql で設定済み）が行います。
 * service_role キーは絶対にここへ書かないでください。
 */

export const SUPABASE_URL = 'https://wnwowflwfrjxebidfurq.supabase.co';
export const SUPABASE_ANON_KEY = 'sb_publishable_u4LYlUW4IY5T1OoGAQ86Eg_B1Ejq0nv';

/** アプリのバージョン（画面表示用） */
export const APP_VERSION = '1.1.0';

/** 在庫不足と判定する割合（初期重量に対する現在重量）。DB 側の 0.2 と揃える。 */
export const LOW_STOCK_RATIO = 0.2;
