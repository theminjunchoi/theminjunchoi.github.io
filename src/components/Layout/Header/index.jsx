import React, { useEffect, useState } from "react"
import styled, { useTheme } from "styled-components"
import { Link, navigate } from "gatsby"
import { title } from "../../../../gatsby-meta-config"
import { useLocation } from "@reach/router"
import { FaSun, FaMoon } from "react-icons/fa"
import { chipHover } from "assets/theme/mixins"
import { langOf, localize, stripLang } from "utils/i18n"

const HeaderWrapper = styled.header`
  display: block;
  position: fixed;
  top: ${props => (props.isHidden ? -64 : 0)}px;
  left: 0;
  right: 0;
  height: 60px;
  background-color: ${props => props.theme.colors.headerBackground};
  box-shadow: ${props => props.theme.shadow.hairline}
    ${props => props.theme.colors.divider};
  backdrop-filter: blur(8px);
  opacity: ${props => (props.isHidden ? 0 : 1)};
  transition: top ${props => props.theme.transition.slow},
    opacity ${props => props.theme.transition.slow};
  z-index: 999;
`

const Inner = styled.div`
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  height: 100%;
  max-width: ${props => props.theme.layout.maxWidth};
  margin: 0 auto;
  padding: 0 ${props => props.theme.space[8]};

  @media (max-width: ${props => props.theme.bp.md}) {
    padding: 0 ${props => props.theme.space[5]};
  }

  @media (max-width: ${props => props.theme.bp.xs}) {
    padding: 0 14px;
  }
`

const BlogTitle = styled.span`
  font-family: 'Noto Sans KR', sans-serif;
  font-weight: 700;
  font-size: ${props => props.theme.font.body};
  letter-spacing: -0.02em;
  color: ${props => props.theme.colors.text};
  justify-self: start;

  & > a {
    text-decoration: none;
    color: inherit;
  }
`

const NavLinks = styled.nav`
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
`

const NavLink = styled.span`
  padding: 6px 12px;
  border-radius: ${props => props.theme.radius.md};
  font-size: ${props => props.theme.font.md};
  font-weight: ${props => (props.active ? "600" : "500")};
  color: ${props =>
    props.active
      ? props.theme.colors.accentText
      : props.theme.colors.tertiaryText};
  background-color: ${props =>
    props.active ? props.theme.colors.accentBg : "transparent"};
  cursor: pointer;
  ${chipHover}

  @media (max-width: ${props => props.theme.bp.xs}) {
    padding: 6px 6px;
    font-size: ${props => props.theme.font.sm};
  }
`

const Controls = styled.div`
  justify-self: end;
  display: flex;
  align-items: center;
  height: 32px;
  padding: 3px;
  border-radius: ${props => props.theme.radius.pill};
  background-color: ${props => props.theme.colors.background};
  box-shadow: inset 0 0 0 1px ${props => props.theme.colors.divider};

  @media (max-width: ${props => props.theme.bp.xs}) {
    margin-left: 6px;
  }
`

const ControlDivider = styled.span`
  width: 1px;
  height: 14px;
  margin: 0 4px;
  background-color: ${props => props.theme.colors.border};
  opacity: 0.7;
`

const IconButton = styled.button`
  display: flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  border-radius: ${props => props.theme.radius.pill};
  background: transparent;
  cursor: pointer;
  transition: background-color ${props => props.theme.transition.fast};

  &:hover {
    background-color: ${props => props.theme.colors.bodyBackground};
  }

  &:focus-visible {
    outline: 2px solid ${props => props.theme.colors.activatedBorder};
    outline-offset: 1px;
  }

  & svg {
    width: 14px;
    height: 14px;
  }

  & svg path {
    fill: ${props => props.theme.colors.icon};
    transition: fill 0.2s;
  }

  &:hover svg path {
    fill: ${props => props.theme.colors.text};
  }
`

const ToggleWrapper = styled.div`
  width: 16px;
  height: 20px;
  overflow: hidden;
`

const IconRail = styled.div`
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  height: 36px;
  position: relative;
  top: ${props => (props.theme === "light" ? "-17px" : "0px")};
  transition: top 0.4s;

  & > svg {
    width: 16px !important;
    height: 16px !important;
    transition: opacity 0.25s;
  }

  & > svg:first-child {
    opacity: ${props => (props.theme === "light" ? 0 : 1)};
  }

  & > svg:last-child {
    opacity: ${props => (props.theme === "dark" ? 0 : 1)};
  }
`

const SLIDE_MS = 180
const LANG_LABELS = { ko: "KO", en: "EN" }
const SWITCH_HINT = { ko: "한국어로 읽기", en: "Read in English" }
const CURRENT_HINT = { ko: "한국어로 보는 중", en: "Reading in English" }

const reducedMotion = () =>
  typeof window !== "undefined" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches


const LangSwitch = styled.nav`
  position: relative;
  display: grid;
  grid-template-columns: 1fr 1fr;
  height: 26px;

  &::before {
    content: "";
    position: absolute;
    inset: 0 auto 0 0;
    width: 50%;
    border-radius: ${props => props.theme.radius.pill};
    background-color: ${props => props.theme.colors.bodyBackground};
    box-shadow: 0 1px 2px ${props => props.theme.colors.headerShadow},
      0 0 0 1px ${props => props.theme.colors.divider};
    transform: translateX(${props => (props.$lang === "en" ? "100%" : "0")});
    transition: transform ${SLIDE_MS}ms cubic-bezier(0.2, 0.7, 0.2, 1);
  }

  @media (prefers-reduced-motion: reduce) {
    &::before {
      transition: none;
    }
  }
`

const LangOption = styled(Link)`
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 34px;
  padding: 0 8px;
  border-radius: ${props => props.theme.radius.pill};
  font-family: "JetBrains Mono", ui-monospace, monospace;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-decoration: none;
  color: ${props =>
    props.$active ? props.theme.colors.text : props.theme.colors.tertiaryText};
  transition: color ${props => props.theme.transition.fast};
  cursor: ${props => (props.$active ? "default" : "pointer")};

  &:hover {
    color: ${props => props.theme.colors.text};
  }

  &:focus-visible {
    outline: 2px solid ${props => props.theme.colors.activatedBorder};
    outline-offset: 1px;
  }

  @media (max-width: ${props => props.theme.bp.xs}) {
    min-width: 26px;
    padding: 0 5px;
    font-size: 10px;
  }
`

const Header = ({ toggleTheme, alternatePath }) => {
  const theme = useTheme()
  const location = useLocation()
  const [scrollY, setScrollY] = useState(0)
  const [hidden, setHidden] = useState(false)

  const lang = langOf(location.pathname)
  const basePath = stripLang(location.pathname)
  const otherPath =
    alternatePath || localize(basePath, lang === "en" ? "ko" : "en")
  const hrefFor = target => (target === lang ? location.pathname : otherPath)

  const [shownLang, setShownLang] = useState(lang)
  useEffect(() => setShownLang(lang), [lang])

  // Let the thumb slide before leaving the page; modified clicks keep browser defaults.
  const switchTo = (e, target) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    e.preventDefault()
    if (target === lang) return
    setShownLang(target)
    const go = () => navigate(otherPath)
    if (reducedMotion()) go()
    else setTimeout(go, SLIDE_MS)
  }

  const isActive = path => {
    if (path === "/") return basePath === "/"
    return basePath.startsWith(path)
  }

  const detectScrollDirection = () => {
    if (scrollY >= window.scrollY) {
      setHidden(false)
    } else if (scrollY < window.scrollY && 400 <= window.scrollY) {
      setHidden(true)
    }
    setScrollY(window.scrollY)
  }

  useEffect(() => {
    window.addEventListener("scroll", detectScrollDirection)
    return () => window.removeEventListener("scroll", detectScrollDirection)
  }, [scrollY])

  useEffect(() => {
    setScrollY(window.scrollY)
  }, [])

  return (
    <HeaderWrapper isHidden={hidden}>
      <Inner>
        <BlogTitle>
          <Link to={localize("/", lang)}>{title}</Link>
        </BlogTitle>

        <NavLinks>
          <Link to={localize("/posts/", lang)} style={{ textDecoration: "none" }}>
            <NavLink active={isActive("/posts")}>Posts</NavLink>
          </Link>
          <Link to={localize("/series/", lang)} style={{ textDecoration: "none" }}>
            <NavLink active={isActive("/series")}>Series</NavLink>
          </Link>
          <a href="https://minjunchoi.dev" style={{ textDecoration: "none" }}>
            <NavLink active={isActive("/about")}>About</NavLink>
          </a>
        </NavLinks>

        <Controls>
          <LangSwitch aria-label={lang === "en" ? "Language" : "언어"} $lang={shownLang}>
            {["ko", "en"].map(target => (
              <LangOption
                key={target}
                to={hrefFor(target)}
                hrefLang={target}
                lang={target}
                title={target === lang ? CURRENT_HINT[target] : SWITCH_HINT[target]}
                aria-current={target === lang ? "true" : undefined}
                $active={target === shownLang}
                onClick={e => switchTo(e, target)}
              >
                {LANG_LABELS[target]}
              </LangOption>
            ))}
          </LangSwitch>
          <ControlDivider aria-hidden="true" />
          <IconButton
            onClick={toggleTheme}
            aria-label={lang === "en" ? "Toggle dark mode" : "다크 모드 전환"}
          >
            <ToggleWrapper>
              <IconRail theme={theme.name}>
                <FaSun />
                <FaMoon />
              </IconRail>
            </ToggleWrapper>
          </IconButton>
        </Controls>
      </Inner>
    </HeaderWrapper>
  )
}

export default Header
