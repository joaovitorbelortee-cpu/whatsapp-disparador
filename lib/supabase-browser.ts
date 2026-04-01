import { createBrowserClient } from "@supabase/ssr"

function getAnonKey() {
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!key) {
    throw new Error("NEXT_PUBLIC_SUPABASE_ANON_KEY nao configurada")
  }
  return key
}

function getSupabaseUrl() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  if (!url) {
    throw new Error("NEXT_PUBLIC_SUPABASE_URL nao configurada")
  }
  return url
}

export function createClient() {
  return createBrowserClient(getSupabaseUrl(), getAnonKey())
}
