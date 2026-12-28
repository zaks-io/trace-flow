import { HeroSection } from '@/components/landing/HeroSection';
import { ProductShowcase } from '@/components/landing/ProductShowcase';
import { SetupSection } from '@/components/landing/SetupSection';
import { PrivacySection } from '@/components/landing/PrivacySection';
import { FooterCTA } from '@/components/landing/FooterCTA';
import { HomePageProvider } from '@/components/landing/HomePageProvider';
import { readServerOnboardingEnv, resolveOnboardingEndpoints } from '@/lib/onboarding-endpoints';

export default function HomePage() {
  const isWaitlistMode = process.env.NEXT_PUBLIC_WAITLIST_MODE === 'true';
  const onboardingEndpoints = resolveOnboardingEndpoints(readServerOnboardingEnv());

  return (
    <HomePageProvider isWaitlistMode={isWaitlistMode}>
      <main>
        <HeroSection isWaitlistMode={isWaitlistMode} />
        <ProductShowcase />
        <SetupSection
          gatewayUrl={onboardingEndpoints.gatewayUrl}
          isHostedProduction={onboardingEndpoints.isHostedProduction}
        />
        <PrivacySection />
        <FooterCTA isWaitlistMode={isWaitlistMode} />
      </main>
    </HomePageProvider>
  );
}
