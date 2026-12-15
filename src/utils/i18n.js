import { useLocation } from "@reach/router"

export const LANGS = ["ko", "en"]
export const DEFAULT_LANG = "ko"

export const langOf = pathname =>
  /^\/en(\/|$)/.test(pathname || "") ? "en" : DEFAULT_LANG

export const stripLang = pathname => (pathname || "/").replace(/^\/en(?=\/|$)/, "") || "/"

export const localize = (path, lang) =>
  lang === "en" ? `/en${path === "/" ? "/" : path}` : path

export const useLang = () => langOf(useLocation().pathname)
