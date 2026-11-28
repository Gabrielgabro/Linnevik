'use client';

import { useRef, useState, type ComponentType } from 'react';
import { useLocale } from '@/contexts/LocaleContext';
import { SUPPORTED_LANGUAGES } from '@/lib/languageConfig';
import { usePathname, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import type { Language } from '@/lib/languageConfig';

interface LanguageSwitcherProps {
  variant?: 'header' | 'footer';
}

const FlagSE = () => (
  <svg width="20" height="15" viewBox="0 0 20 15" fill="none" xmlns="http://www.w3.org/2000/svg">
    <rect width="20" height="15" fill="#005293"/>
    <rect x="6" width="3" height="15" fill="#FECB00"/>
    <rect y="6" width="20" height="3" fill="#FECB00"/>
  </svg>
);

const FlagGB = () => (
  <svg width="20" height="15" viewBox="0 0 60 30" fill="none" xmlns="http://www.w3.org/2000/svg">
    <rect width="60" height="30" fill="#012169"/>
    <path d="M0 0L60 30M60 0L0 30" stroke="white" strokeWidth="6"/>
    <clipPath id="diagonal">
      <path d="M0 0L60 30M60 0L0 30" strokeWidth="6"/>
    </clipPath>
    <path d="M0 0L60 30M60 0L0 30" stroke="#C8102E" strokeWidth="4"/>
    <path d="M30 0V30M0 15H60" stroke="white" strokeWidth="10"/>
    <path d="M30 0V30M0 15H60" stroke="#C8102E" strokeWidth="6"/>
  </svg>
);

export default function LanguageSwitcher({ variant = 'header' }: LanguageSwitcherProps) {
  const { locale: currentLang } = useLocale();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // Menyn öppnas av muspekaren (hover), av tangentbordet (fokus, Enter) och
  // av ett tryck. Förr fanns bara hover, och den som tabbade dit kom aldrig
  // åt språken (stresstest 2026-11-28).
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const flagMap: Partial<Record<Language, ComponentType>> = {
    sv: FlagSE,
    en: FlagGB,
  };

  const languages = SUPPORTED_LANGUAGES.map((lang) => ({
    code: lang.code as Language,
    label: lang.label,
    flag: flagMap[lang.code as Language],
  }));

  // Remove current locale from pathname and build new URL with query params
  const getLocalizedPath = (newLocale: Language) => {
    const pathWithoutLocale = pathname.replace(/^\/(sv|en)/, '') || '/';
    const queryString = searchParams.toString();
    const query = queryString ? `?${queryString}` : '';
    return `/${newLocale}${pathWithoutLocale}${query}`;
  };

  const persistLocaleChoice = (newLocale: Language) => {
    document.cookie = `NEXT_LOCALE=${newLocale}; Path=/; Max-Age=31536000; SameSite=Lax`;
  };

  const currentLanguage = languages.find(lang => lang.code === currentLang);

  if (variant === 'footer') {
    return (
      <div className="flex items-center justify-center gap-3">
        {languages.map((lang) => (
          <Link
            key={lang.code}
            href={getLocalizedPath(lang.code)}
            onClick={() => persistLocaleChoice(lang.code)}
            className={`text-sm transition-all ${
              currentLang === lang.code
                ? 'text-primary font-medium'
                : 'text-secondary hover:text-primary'
            }`}
          >
            {lang.label}
          </Link>
        ))}
      </div>
    );
  }

  const CurrentFlag = currentLanguage?.flag;

  return (
    <div
      ref={menuRef}
      className="relative group"
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        setOpen(false);
        // Fokus i menyn håller den öppen via `focus-within`.
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      }}
      onBlur={event => {
        if (!menuRef.current?.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        type="button"
        className="flex items-center gap-2 px-3 py-2 rounded-full text-secondary hover-surface focus-visible:outline focus-visible:outline-2 focus-visible:outline-current transition-colors"
        aria-label="Change language"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen(current => !current)}
      >
        <span className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity duration-200">
          {CurrentFlag && <CurrentFlag />}
        </span>
        <span className="text-sm font-medium">{currentLanguage?.code.toUpperCase()}</span>
      </button>

      <div
        className={`absolute right-0 mt-1 py-1 bg-white dark:bg-gray-800 rounded-lg shadow-lg ring-1 ring-black/5 dark:ring-white/10 group-hover:opacity-100 group-hover:visible group-focus-within:opacity-100 group-focus-within:visible transition-all duration-200 min-w-[140px] ${open ? 'opacity-100 visible' : 'opacity-0 invisible'}`}
      >
        {languages.map((lang) => {
          const Flag = lang.flag;
          return (
            <Link
              key={lang.code}
              href={getLocalizedPath(lang.code)}
              onClick={() => {
                persistLocaleChoice(lang.code);
                setOpen(false);
              }}
              className={`w-full text-left px-4 py-2 text-sm flex items-center gap-3 transition-colors ${
                currentLang === lang.code
                  ? 'bg-gray-50 dark:bg-gray-700 text-primary font-medium'
                  : 'text-secondary hover:bg-gray-50 dark:hover:bg-gray-700'
              }`}
            >
              {Flag ? <Flag /> : <span className="text-xs font-semibold">{lang.code.toUpperCase()}</span>}
              <span>{lang.label}</span>
            </Link>
          );
        })}
      </div>
    </div>
  );
}
