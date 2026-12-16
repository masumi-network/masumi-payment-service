import { Button } from '@/components/ui/button';
import { useRouter } from 'next/router';
import Link from 'next/link';
import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  Settings,
  Sun,
  Moon,
  MessageSquare,
  BookOpen,
  PanelLeft,
  Bell,
  Search,
  Command,
  AlertTriangle,
} from 'lucide-react';
import { useTheme } from '@/lib/contexts/ThemeContext';
import { useSidebar } from '@/lib/contexts/SidebarContext';
import { cn } from '@/lib/utils';
import { useTransactions } from '@/lib/hooks/useTransactions';
import { useWalletAlertNotifications } from '@/lib/hooks/useWalletAlertNotifications';
import { NotificationsDialog } from '@/components/notifications/NotificationsDialog';
import { SearchDialog } from '@/components/search/SearchDialog';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useAppContext } from '@/lib/contexts/AppContext';
import MasumiLogo from '@/components/MasumiLogo';
import { formatCount } from '@/lib/utils';
import MasumiIconFlat from '@/components/MasumiIconFlat';
import { usePaymentSourceExtendedAll } from '@/lib/hooks/usePaymentSourceExtendedAll';
import { NetworkSourceCard } from '@/components/layout/PaymentSourceSelector';
import { PaymentSourceTypeBadge } from '@/components/payment-sources/PaymentSourceTypeBadge';
import {
  DEFAULT_PAYMENT_SOURCE_TYPE,
  hasLegacyOnlyPaymentSources as networkHasLegacyOnlyPaymentSources,
  isV2PaymentSource,
} from '@/lib/payment-source-type';
import { X402SetupBanner } from '@/components/x402/X402SetupBanner';
import { PublicEncryptionKeyBanner } from '@/components/layout/PublicEncryptionKeyBanner';
import { PublicAdminKeyBanner } from '@/components/api-keys/PublicAdminKeyBanner';
import { useX402NetworksForSession } from '@/lib/hooks/useX402';
import { chainsForEnv } from '@/lib/x402-rail';
import { buildMainNavigation } from '@/components/layout/main-navigation';
import { COSIGN_DASHBOARD_URL } from '@/lib/cosign-demo';
import { railHomePath, setupPath } from '@/lib/x402-navigation';
import { MASUMI_DOCUMENTATION_URL, MASUMI_PRESS_URL, MASUMI_SUPPORT_URL } from '@/lib/masumi-links';
interface MainLayoutProps {
  children: React.ReactNode;
}

export function MainLayout({ children }: MainLayoutProps) {
  const router = useRouter();
  const { theme, setThemePreference, isChangingTheme } = useTheme();
  const { newTransactionsCount } = useTransactions();
  const [isNotificationsOpen, setIsNotificationsOpen] = useState(false);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const {
    collapsed,
    setCollapsed,
    isHovered,
    setIsHovered,
    shouldAnimateIcon,
    hasAnimatedNav,
    markNavAnimated,
  } = useSidebar();
  const sideBarWidth = 280;
  const sideBarWidthCollapsed = 96;
  const [isMac, setIsMac] = useState(false);
  const {
    network,
    setNetwork,
    isChangingNetwork,
    isSetupMode,
    setupWizardStep,
    setSetupWizardStep,
    activeRail,
    capabilities,
  } = useAppContext();
  const [showNetworkSwitchConfirm, setShowNetworkSwitchConfirm] = useState(false);
  const [pendingNetwork, setPendingNetwork] = useState<'Preprod' | 'Mainnet' | null>(null);
  const isFirstNavMount = !hasAnimatedNav;
  const sidebarNavRef = useRef<HTMLElement>(null);
  const [sidebarNavScroll, setSidebarNavScroll] = useState({ atTop: true, atBottom: true });

  const updateSidebarNavScroll = useCallback(() => {
    const nav = sidebarNavRef.current;
    if (!nav) return;

    const { scrollTop, scrollHeight, clientHeight } = nav;
    const canScroll = scrollHeight - clientHeight > 1;
    const atTop = scrollTop <= 1;
    const atBottom = scrollTop + clientHeight >= scrollHeight - 1;

    setSidebarNavScroll({
      atTop: !canScroll || atTop,
      atBottom: !canScroll || atBottom,
    });
  }, []);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      queueMicrotask(() => setIsMac(window.navigator.userAgent.includes('Macintosh')));
    }
  }, []);

  useEffect(() => {
    if (!hasAnimatedNav) {
      const timer = setTimeout(() => markNavAnimated(), 1000);
      return () => clearTimeout(timer);
    }
  }, [hasAnimatedNav, markNavAnimated]);

  const applyBlurTransition = useCallback((isActive: boolean) => {
    if (!isActive) return;
    const app = document.getElementById('__next');
    if (!app) return;

    app.style.transition = 'all 0.2s ease';
    app.style.filter = 'blur(10px)';
    app.style.pointerEvents = 'none';
    app.style.opacity = '1';
    app.style.scale = '1.1';

    const timer = setTimeout(() => {
      app.style.filter = '';
      app.style.pointerEvents = 'auto';
      app.style.opacity = '1';
      app.style.scale = '1';
    }, 200);

    return () => {
      clearTimeout(timer);
      const el = document.getElementById('__next');
      if (el) {
        el.style.filter = '';
        el.style.transition = '';
        el.style.pointerEvents = 'auto';
        el.style.opacity = '1';
        el.style.scale = '1';
      }
    };
  }, []);

  useEffect(() => applyBlurTransition(isChangingTheme), [isChangingTheme, applyBlurTransition]);
  useEffect(() => applyBlurTransition(isChangingNetwork), [isChangingNetwork, applyBlurTransition]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsSearchOpen(true);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);
  const { paymentSources } = usePaymentSourceExtendedAll();
  const currentNetworkPaymentSources = useMemo(
    () => paymentSources.filter((ps) => ps.network === network),
    [network, paymentSources],
  );
  const hasPaymentSources = currentNetworkPaymentSources.length > 0;
  const hasV2PaymentSource = currentNetworkPaymentSources.some(isV2PaymentSource);
  // Hydra is V2-only (ADR 0005). Show the nav whenever the current network has a
  // V2 source at all, not only when the *selected* source is V2 — otherwise the
  // link flickers off during load / when another source is selected, hiding the
  // very page users go to in order to set up a head.
  const canShowHydraNav = hasV2PaymentSource;
  const hasLegacyOnlyPaymentSources = networkHasLegacyOnlyPaymentSources(
    currentNetworkPaymentSources,
  );
  const { networks: x402Networks, isLoading: x402Loading } = useX402NetworksForSession({
    silentErrors: true,
  });
  // The x402 rail stands on its own: an operator working the EVM rail shouldn't be forced
  // into Cardano setup just because no Cardano source exists. Keyed on the rail being active
  // with chains available for the env (not on a facilitator), so the x402 nav shows while
  // the rail is being configured, not only once fully set up. Stay optimistic while the
  // chain list is still loading so we don't flash the Cardano setup-only nav for an EVM
  // operator; once loaded, a rail with no chains correctly drops back to setup.
  const isX402Standalone =
    activeRail === 'x402' && (x402Loading || chainsForEnv(x402Networks, network).length > 0);
  const {
    activeWalletAlertCount,
    unacknowledgedWalletAlertCount,
    unacknowledgedWalletAlerts,
    acknowledgeWalletAlerts,
  } = useWalletAlertNotifications();
  const walletAlertLabel = useMemo(() => {
    if (activeWalletAlertCount === 0) return undefined;

    return activeWalletAlertCount === 1
      ? '1 wallet has an active low-balance alert'
      : `${activeWalletAlertCount} wallets have active low-balance alerts`;
  }, [activeWalletAlertCount]);
  const notificationCount = newTransactionsCount + unacknowledgedWalletAlertCount;

  const navItems = useMemo(
    () =>
      buildMainNavigation({
        activeRail,
        canAdmin: capabilities.canAdmin,
        canPay: capabilities.canPay,
        canShowHydraNav,
        canShowCosignDemo: COSIGN_DASHBOARD_URL != null,
        hasPaymentSources,
        isSetupMode,
        isX402Standalone,
        setupHref: setupPath(activeRail, router.pathname),
        transactionBadge: formatCount(newTransactionsCount),
        walletAlertCount: activeWalletAlertCount,
        walletAlertLabel,
      }),
    [
      activeRail,
      capabilities.canAdmin,
      capabilities.canPay,
      canShowHydraNav,
      hasPaymentSources,
      isSetupMode,
      isX402Standalone,
      router.pathname,
      newTransactionsCount,
      activeWalletAlertCount,
      walletAlertLabel,
    ],
  );

  useEffect(() => {
    const nav = sidebarNavRef.current;
    if (!nav) return;

    const syncScrollState = () => updateSidebarNavScroll();
    const frame = requestAnimationFrame(syncScrollState);
    const resizeObserver = new ResizeObserver(syncScrollState);
    resizeObserver.observe(nav);

    return () => {
      cancelAnimationFrame(frame);
      resizeObserver.disconnect();
    };
  }, [updateSidebarNavScroll, navItems.length, collapsed, isHovered]);

  const handleNetworkChange = (newNetwork: 'Preprod' | 'Mainnet') => {
    if (newNetwork === network) return;
    if (router.pathname === '/setup' || router.pathname === '/x402-setup') {
      if (setupWizardStep > 0) {
        setPendingNetwork(newNetwork);
        setShowNetworkSwitchConfirm(true);
        return;
      }
      setNetwork(newNetwork);
      setSetupWizardStep(0);
      router.replace(setupPath(activeRail, router.pathname) + '?network=' + newNetwork, undefined, {
        shallow: true,
      });
      return;
    }
    setNetwork(newNetwork);
  };

  const confirmNetworkSwitch = () => {
    const targetNetwork = pendingNetwork;
    setShowNetworkSwitchConfirm(false);
    setPendingNetwork(null);
    if (targetNetwork === null) return;
    setNetwork(targetNetwork);
    if (router.pathname === '/setup' || router.pathname === '/x402-setup') {
      setSetupWizardStep(0);
      router.replace(
        setupPath(activeRail, router.pathname) + '?network=' + targetNetwork,
        undefined,
        { shallow: true },
      );
    }
  };

  return (
    <div
      className="fixed inset-0 flex w-full overflow-hidden bg-background"
      onClick={(e) => e.stopPropagation()}
    >
      <aside
        className={cn(
          'fixed left-0 top-0 z-40 flex h-screen flex-col overflow-hidden border-r transition-[width] duration-300',
          'bg-[#FAFAFA] dark:bg-[#111]',
        )}
        data-collapsed={collapsed}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
        style={{
          width: collapsed && !isHovered ? `${sideBarWidthCollapsed}px` : `${sideBarWidth}px`,
          pointerEvents: 'auto',
        }}
      >
        <div
          className={cn(
            'relative z-10 shrink-0 bg-[#FAFAFA] dark:bg-[#111]',
            !sidebarNavScroll.atTop &&
              'after:pointer-events-none after:absolute after:-bottom-6 after:left-0 after:right-0 after:z-10 after:h-6 after:bg-gradient-to-b after:from-[#FAFAFA] after:to-transparent dark:after:from-[#111] dark:after:to-transparent',
          )}
        >
          <div className="border-b border-border">
            <div
              className={cn(
                'flex h-14 min-h-14 max-h-14 items-center px-4',
                collapsed && !isHovered ? 'justify-center' : 'justify-between',
              )}
            >
              {!(collapsed && !isHovered) ? (
                <Link
                  href={railHomePath(activeRail)}
                  key="masumi-logo-full"
                  className="flex h-full items-center"
                >
                  <MasumiLogo />
                </Link>
              ) : (
                <Link
                  href={railHomePath(activeRail)}
                  key="masumi-logo-icon"
                  className="flex items-center justify-center w-8 h-8"
                  style={
                    shouldAnimateIcon && collapsed && !isHovered
                      ? {
                          animation: 'rotateIn 0.3s ease-out',
                        }
                      : undefined
                  }
                >
                  <MasumiIconFlat className="w-6 h-6" />
                </Link>
              )}
              {!(collapsed && !isHovered) && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                  className={cn(
                    'h-8 w-8',
                    collapsed ? 'text-muted-foreground opacity-50' : 'text-foreground opacity-100',
                  )}
                  onClick={() => setCollapsed(!collapsed)}
                >
                  <PanelLeft className={cn('h-4 w-4 transition-transform duration-300')} />
                </Button>
              )}
            </div>
          </div>

          <div
            className={cn(
              'w-full min-w-0 overflow-hidden px-2 pt-2 pb-0',
              collapsed && !isHovered && 'flex justify-center',
            )}
          >
            <NetworkSourceCard
              collapsed={collapsed && !isHovered}
              onNetworkChange={handleNetworkChange}
            />
          </div>
        </div>

        <nav
          ref={sidebarNavRef}
          onScroll={updateSidebarNavScroll}
          className={cn(
            'flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto overscroll-contain pb-2 pt-2',
            '[scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden',
            collapsed && !isHovered ? 'px-0 items-center' : 'px-2',
          )}
        >
          {navItems.map((item, index) => {
            const Icon = item.icon;
            const isDev = item.href === '/developers';
            const isActive = router.pathname === item.href;
            const showSeparator = index > 0 && item.group !== navItems[index - 1].group;
            return (
              <div
                key={item.href}
                className={isFirstNavMount ? 'animate-fade-in-up opacity-0' : undefined}
                style={
                  isFirstNavMount
                    ? { animationDelay: `${300 + Math.min(index, 7) * 40}ms` }
                    : undefined
                }
              >
                {showSeparator && (
                  <div
                    className={cn(
                      'my-1.5',
                      collapsed && !isHovered ? 'mx-1' : 'mx-2',
                      'border-t border-border',
                    )}
                  />
                )}
                <Link
                  href={item.href}
                  onMouseEnter={() => {
                    // Warm the target route's bundle on hover so the click lands
                    // on an already-prefetched page (belt-and-suspenders over
                    // Link's default viewport prefetch).
                    if (item.href.startsWith('/')) void router.prefetch(item.href);
                  }}
                  className={cn(
                    'flex items-center rounded-lg text-sm transition-colors duration-150 relative sidebar-active-indicator',
                    isDev
                      ? isActive
                        ? 'bg-violet-500/15 dark:bg-violet-500/20 font-bold text-violet-700 dark:text-violet-300 is-active'
                        : 'hover:bg-violet-500/10 dark:hover:bg-violet-500/10 text-violet-600 dark:text-violet-400'
                      : cn(
                          'hover:bg-[#F4F4F5] dark:hover:bg-secondary',
                          isActive && 'bg-[#F4F4F5] dark:bg-secondary font-bold is-active',
                        ),
                    collapsed && !isHovered ? 'h-10 w-10 justify-center' : 'px-3 h-10 gap-3',
                  )}
                  title={
                    collapsed && !isHovered
                      ? item.notificationDot && item.notificationLabel
                        ? `${item.name} • ${item.notificationLabel}`
                        : item.name
                      : undefined
                  }
                >
                  <Icon className={cn('h-4 w-4', item.iconClassName)} />
                  {!(collapsed && !isHovered) && <span className="truncate">{item.name}</span>}
                  {!(collapsed && !isHovered) && item.beta && (
                    <span className="ml-auto rounded-full border border-border bg-secondary px-1.5 py-0.5 text-[10px] font-medium uppercase leading-none tracking-wide text-muted-foreground">
                      Beta
                    </span>
                  )}
                  {!(collapsed && !isHovered) && !item.beta && item.badge && (
                    <span
                      key={item.badge}
                      className="ml-auto flex h-5 min-w-5 items-center justify-center rounded-full bg-red-500 px-1 text-xs font-normal text-white animate-pop-in"
                    >
                      {item.badge}
                    </span>
                  )}
                  {!(collapsed && !isHovered) && !item.badge && item.notificationDot && (
                    <>
                      <span
                        aria-hidden="true"
                        className="ml-auto h-2.5 w-2.5 rounded-full bg-amber-500 shadow-[0_0_0_4px_rgba(245,158,11,0.16)] animate-pop-in"
                      />
                      {item.notificationLabel && (
                        <span className="sr-only">{item.notificationLabel}</span>
                      )}
                    </>
                  )}
                  {collapsed && !isHovered && item.badge && (
                    <span
                      key={item.badge}
                      className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500 px-1 text-xs font-normal text-white animate-pop-in"
                    >
                      {item.badge}
                    </span>
                  )}
                  {collapsed && !isHovered && !item.badge && item.notificationDot && (
                    <>
                      <span
                        aria-hidden="true"
                        className="absolute right-2.5 top-2.5 h-2 w-2 rounded-full bg-amber-500 shadow-[0_0_0_3px_rgba(245,158,11,0.16)] animate-pop-in"
                      />
                      {item.notificationLabel && (
                        <span className="sr-only">{item.notificationLabel}</span>
                      )}
                    </>
                  )}
                </Link>
              </div>
            );
          })}
        </nav>

        <div
          className={cn(
            'relative shrink-0 px-2 pb-2 pt-2 transition-all duration-300',
            'bg-gradient-to-t from-[#FAFAFA] via-[#FAFAFA] to-[#FAFAFA]/80',
            'dark:from-[#111] dark:via-[#111] dark:to-[#111]/80',
            !sidebarNavScroll.atBottom &&
              'before:pointer-events-none before:absolute before:-top-8 before:left-0 before:right-0 before:h-8 before:bg-gradient-to-t before:from-[#FAFAFA] before:to-transparent dark:before:from-[#111] dark:before:to-transparent',
            collapsed && !isHovered && 'px-0',
          )}
        >
          <div className={cn('mb-2', collapsed && !isHovered ? 'flex justify-center' : '')}>
            <Link
              href="/settings"
              className={cn(
                'flex items-center rounded-lg text-sm transition-colors duration-150 relative sidebar-active-indicator',
                'hover:bg-[#F4F4F5] dark:hover:bg-secondary',
                router.pathname === '/settings' &&
                  'bg-[#F4F4F5] dark:bg-secondary font-bold is-active',
                collapsed && !isHovered ? 'h-10 w-10 justify-center' : 'px-3 h-10 gap-3',
              )}
              title={collapsed && !isHovered ? 'Settings' : undefined}
            >
              <Settings className="h-4 w-4" />
              {!(collapsed && !isHovered) && <span className="truncate">Settings</span>}
            </Link>
          </div>
          <div className="border-t border-border mx-2 mb-2" />
          <div className="flex items-center justify-between px-2">
            <div
              className={cn(
                'flex items-center gap-0 text-xs text-muted-foreground',
                collapsed && !isHovered && 'hidden',
              )}
            >
              <Link
                href={MASUMI_PRESS_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="truncate hover:text-foreground transition-colors"
              >
                Press
              </Link>
              <span className="mx-2 text-muted-foreground/40">|</span>
              <Link
                href="https://www.house-of-communication.com/de/en/footer/privacy-policy.html"
                target="_blank"
                rel="noopener noreferrer"
                className="truncate hover:text-foreground transition-colors"
              >
                Privacy
              </Link>
            </div>
            <Button
              variant="ghost"
              size="icon"
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              className={cn('h-8 w-8', collapsed && !isHovered && 'mx-auto')}
              onClick={() => setThemePreference(theme === 'dark' ? 'light' : 'dark')}
            >
              {theme === 'dark' ? (
                <Sun key="sun" className="h-4 w-4 animate-pop-in" />
              ) : (
                <Moon key="moon" className="h-4 w-4 animate-pop-in" />
              )}
            </Button>
          </div>
        </div>
      </aside>

      <div
        className="flex h-full min-h-0 w-screen flex-col transition-all duration-300"
        style={{
          paddingLeft: collapsed && !isHovered ? `${sideBarWidthCollapsed}px` : `${sideBarWidth}px`,
        }}
      >
        <header className="z-20 shrink-0 border-b border-border bg-background/80 backdrop-blur-md">
          <div className="max-w-[1400px] mx-auto w-full">
            <div className="flex h-14 min-h-14 max-h-14 items-center justify-between gap-4 px-4">
              <div
                className="flex flex-1 max-w-[220px] cursor-pointer items-center gap-2 rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background"
                onClick={() => setIsSearchOpen(true)}
              >
                <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate text-muted-foreground">Search…</span>
                <span className="pointer-events-none flex shrink-0 items-center gap-1">
                  <kbd className="bg-muted text-muted-foreground inline-flex size-5 shrink-0 items-center justify-center rounded-sm border border-border p-0 font-mono text-[9px] font-medium leading-none">
                    {isMac ? <Command className="h-3 w-3" aria-hidden /> : 'Ctrl'}
                  </kbd>
                  <kbd className="bg-muted text-muted-foreground inline-flex size-5 shrink-0 items-center justify-center rounded-sm border border-border p-0 font-mono text-[10px] font-medium leading-none">
                    K
                  </kbd>
                </span>
              </div>

              <div className="flex items-center gap-4">
                <Button variant="outline" size="sm" asChild>
                  <Link
                    href={MASUMI_DOCUMENTATION_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-2"
                  >
                    <BookOpen className="h-4 w-4" />
                    Documentation
                  </Link>
                </Button>
                <Button variant="outline" size="sm" asChild>
                  <Link
                    href={MASUMI_SUPPORT_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-2"
                  >
                    <MessageSquare className="h-4 w-4" />
                    Support
                  </Link>
                </Button>
                <Button
                  variant={notificationCount ? 'default' : 'outline'}
                  size="sm"
                  className={cn(
                    'h-8 px-3 flex items-center gap-2',
                    notificationCount
                      ? 'bg-red-500 text-white hover:bg-red-600 dark:bg-red-500 dark:text-white dark:hover:bg-red-600'
                      : '',
                  )}
                  onClick={() => setIsNotificationsOpen(true)}
                >
                  <Bell className="h-4 w-4" />
                  {formatCount(notificationCount)}
                </Button>
              </div>
            </div>
          </div>
        </header>

        <main className="relative z-10 min-h-0 w-full flex-1 overflow-y-auto overscroll-contain animate-content-fade-in">
          <PublicAdminKeyBanner />
          {capabilities.canAdmin && <PublicEncryptionKeyBanner />}
          {capabilities.canAdmin && activeRail === 'x402' && !isSetupMode && (
            <div className="mx-auto w-full max-w-[1400px] px-4 pt-4">
              <X402SetupBanner />
            </div>
          )}
          {capabilities.canAdmin &&
            activeRail !== 'x402' &&
            hasLegacyOnlyPaymentSources &&
            !isSetupMode &&
            // The payment-sources page renders its own richer V2 setup banner, so
            // suppress the global one there to avoid showing it twice.
            router.pathname !== '/payment-sources' && (
              <div className="border-b border-amber-200 bg-amber-50 text-amber-950 dark:border-amber-900/50 dark:bg-amber-950/20 dark:text-amber-100">
                <div className="mx-auto flex max-w-[1400px] flex-col gap-3 px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex gap-3">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-300" />
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">V2 is not set up for {network}</span>
                        <PaymentSourceTypeBadge
                          paymentSourceType={DEFAULT_PAYMENT_SOURCE_TYPE}
                          showDefault
                        />
                      </div>
                      <p className="opacity-85">
                        Your V1 payment source stays active. Run the one-time V2 setup when you are
                        ready to migrate agents.
                      </p>
                    </div>
                  </div>
                  <Button size="sm" asChild>
                    <Link href={`/setup?network=${network}`}>Start V2 setup</Link>
                  </Button>
                </div>
              </div>
            )}
          <div className="max-w-[1400px] mx-auto w-full p-8 px-4">{children}</div>
        </main>
      </div>

      <SearchDialog open={isSearchOpen} onOpenChange={setIsSearchOpen} />

      <Dialog
        open={showNetworkSwitchConfirm}
        onOpenChange={(open) => {
          setShowNetworkSwitchConfirm(open);
          if (!open) setPendingNetwork(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Switch network?</DialogTitle>
            <DialogDescription>
              Switching network cancels the current setup and starts it again for the new network.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              type="button"
              variant="outline"
              onClick={() => setShowNetworkSwitchConfirm(false)}
            >
              Cancel
            </Button>
            <Button type="button" onClick={confirmNetworkSwitch}>
              Continue
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {isNotificationsOpen && (
        <NotificationsDialog
          open={isNotificationsOpen}
          onClose={() => setIsNotificationsOpen(false)}
          walletAlerts={unacknowledgedWalletAlerts}
          onAcknowledgeWalletAlerts={acknowledgeWalletAlerts}
        />
      )}
    </div>
  );
}
