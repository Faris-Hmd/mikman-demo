import React from 'react';

interface BrandLogoProps {
  size?: number;
  iconSize?: number;
  showText?: boolean;
  collapsed?: boolean;
  textTitle?: string;
  subtitle?: string;
  className?: string;
}

export default function BrandLogo({
  size = 36,
  showText = false,
  collapsed = false,
  textTitle = 'MIKMAN Al Neelain',
  subtitle,
  className = '',
}: BrandLogoProps) {
  const heightPx = size <= 32 ? 28 : size <= 36 ? 34 : 48;

  return (
    <div className={`flex items-center gap-2.5 ${className}`}>
      {collapsed ? (
        <img
          src="/neelain-crest.png"
          alt="Al Neelain University"
          style={{ height: `${heightPx}px`, width: `${heightPx}px`, objectFit: 'contain' }}
          className="shrink-0"
        />
      ) : (
        <>
          <img
            src="/neelain-logo.png"
            alt="Al Neelain University"
            style={{ height: `${heightPx}px`, width: 'auto', objectFit: 'contain' }}
            className="neelain-logo-light shrink-0"
          />
          <img
            src="/neelain-logo-dark.png"
            alt="Al Neelain University"
            style={{ height: `${heightPx}px`, width: 'auto', objectFit: 'contain' }}
            className="neelain-logo-dark shrink-0"
          />
        </>
      )}
      {showText && !collapsed && (
        <div className="flex flex-col text-start">
          <h1 className="brand-logo-title">
            {textTitle}
          </h1>
          {subtitle && (
            <span className="brand-logo-subtitle">
              {subtitle}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
