import type { Metadata } from "next";
import { cache } from "react";
import { Inter } from "next/font/google";
import "./globals.css";
import { AccentColorProvider } from "@/components/AccentColorProvider";
import { ServiceWorkerProvider } from "@/components/ServiceWorkerProvider";
import { StorageConfigProvider, type StorageProvider } from "@/components/StorageConfigProvider";
import { ACCENT_COLORS, isAccentColorKey, type AccentColorKey } from "@/lib/accent-colors";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages } from "next-intl/server";
import { headers } from "next/headers";
import { prisma } from "@/lib/db";

const inter = Inter({ subsets: ["latin"], variable: "--font-inter" });

// Force Node.js runtime across the app to allow use of Node APIs (e.g., crypto).
export const runtime = 'nodejs';

// Prevent caching to ensure fresh appearance settings on every request
export const dynamic = 'force-dynamic';

// Deduplicate the Settings query across generateMetadata() and RootLayout() per request
const getLayoutSettings = cache(async () => {
  try {
    const row = await prisma.settings.findUnique({
      where: { id: 'default' },
      select: { defaultTheme: true, accentColor: true, brandingFaviconPath: true },
    })
    const accentColor: AccentColorKey = row?.accentColor && isAccentColorKey(row.accentColor)
      ? row.accentColor
      : 'blue'
    return {
      defaultTheme: row?.defaultTheme || 'auto',
      accentColor,
      brandingFaviconPath: row?.brandingFaviconPath || null,
    }
  } catch {
    return {
      defaultTheme: 'auto',
      accentColor: 'blue' as AccentColorKey,
      brandingFaviconPath: null,
    }
  }
})

export async function generateMetadata(): Promise<Metadata> {
  const settings = await getLayoutSettings()
  const customFavicon = settings.brandingFaviconPath

  const icons: Metadata['icons'] = customFavicon
    ? {
        icon: [{ url: customFavicon }],
        apple: [{ url: customFavicon }],
        shortcut: customFavicon,
      }
    : {
        icon: [
          { url: '/brand/icon.svg', type: 'image/svg+xml' },
          { url: '/brand/icon-192.svg', type: 'image/svg+xml', sizes: '192x192' },
          { url: '/brand/icon-512.svg', type: 'image/svg+xml', sizes: '512x512' },
        ],
        apple: [
          { url: '/brand/icon-192.svg', sizes: '192x192', type: 'image/svg+xml' },
        ],
        shortcut: '/brand/icon.svg',
      }

  return {
    title: "Frameback",
    description: "Video review and approval platform",
    manifest: '/manifest.json',
    icons,
    appleWebApp: {
      capable: true,
      statusBarStyle: 'black-translucent',
      title: 'Frameback',
    },
  }
}

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 5,
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#ffffff' },
    { media: '(prefers-color-scheme: dark)', color: '#121212' },
  ],
}

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Fetch admin appearance settings, locale, and nonce server-side
  const appearance = await getLayoutSettings()
  const locale = await getLocale()
  const messages = await getMessages()
  const headersList = await headers()
  const nonce = headersList.get('x-nonce') || ''
  const storageProvider = (process.env.STORAGE_PROVIDER === 's3' ? 's3' : 'local') as StorageProvider

  const serializedAccentMap = JSON.stringify(
    Object.fromEntries(
      Object.entries(ACCENT_COLORS).map(([k, v]) => [k, { light: v.light, lightFg: v.lightFg, dark: v.dark, darkFg: v.darkFg }])
    )
  )

  return (
    <html lang={locale} suppressHydrationWarning className={inter.variable}>
      <head>
        <script
          nonce={nonce}
          dangerouslySetInnerHTML={{
            __html: `window.__STORAGE_PROVIDER__=${JSON.stringify(storageProvider)};(function() {
                try {
                  var serverDefaultTheme = ${JSON.stringify(appearance.defaultTheme)};
                  var serverAccentColor = ${JSON.stringify(appearance.accentColor)};
                  var accentColors = ${serializedAccentMap};

                  // Persist fresh server defaults so client components stay in sync without FOUC
                  try {
                    localStorage.setItem('adminDefaultTheme', serverDefaultTheme);
                    localStorage.setItem('adminAccentColor', serverAccentColor);
                  } catch (e) {}

                  // Apply theme: explicit user preference wins, otherwise fresh server default
                  var userTheme = localStorage.getItem('theme');
                  var isDark = false;
                  if (userTheme === 'dark') {
                    document.documentElement.classList.add('dark');
                    isDark = true;
                  } else if (userTheme === 'light') {
                    document.documentElement.classList.remove('dark');
                  } else {
                    if (serverDefaultTheme === 'dark') {
                      document.documentElement.classList.add('dark');
                      isDark = true;
                    } else if (serverDefaultTheme === 'light') {
                      document.documentElement.classList.remove('dark');
                    } else if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
                      document.documentElement.classList.add('dark');
                      isDark = true;
                    }
                  }

                  // Apply fresh server accent color (including WCAG-calibrated foreground)
                  var color = accentColors[serverAccentColor] || accentColors.blue;
                  if (color) {
                    var hsl = isDark ? color.dark : color.light;
                    var fg = isDark ? color.darkFg : color.lightFg;
                    var parts = hsl.split(' ');
                    var h = parts[0], s = parts[1];
                    document.documentElement.style.setProperty('--primary', hsl);
                    document.documentElement.style.setProperty('--primary-foreground', fg);
                    document.documentElement.style.setProperty('--ring', hsl);
                    document.documentElement.style.setProperty('--accent-foreground', hsl);
                    document.documentElement.style.setProperty('--primary-visible', isDark ? h + ' ' + s + ' 20%' : h + ' ' + s + ' 94%');
                  }
                } catch (e) {}
              })();
            `,
          }}
        />
      </head>
      <body className={`${inter.className} flex flex-col min-h-dvh overflow-x-hidden`}>
        <NextIntlClientProvider messages={messages}>
          <StorageConfigProvider provider={storageProvider}>
            <AccentColorProvider
              initialAccentColor={appearance.accentColor}
              initialDefaultTheme={appearance.defaultTheme}
            />
            <ServiceWorkerProvider />
            <main className="flex-1 min-h-0 flex flex-col">{children}</main>
          </StorageConfigProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
