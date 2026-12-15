import { useIsDesktopApp } from './useIsDesktopApp';
import { useIsPhoneLayout } from './useIsPhoneLayout';
import { useIsTabletLayout } from './useIsTabletLayout';

export type DeviceClass = 'desktop' | 'tablet' | 'phone';

export function resolveDeviceClass({
  isDesktop,
  isTablet,
  isPhone,
}: {
  isDesktop: boolean;
  isTablet: boolean;
  isPhone: boolean;
}): DeviceClass {
  if (isPhone) return 'phone';
  if (isDesktop) return 'desktop';
  if (isTablet) return 'tablet';
  // Coarse-pointer landscape viewports wider than 1180px lack fine-pointer
  // desktop capabilities and are not phones; classify them as tablets.
  return 'tablet';
}

export function useDeviceClass(): DeviceClass {
  const isDesktop = useIsDesktopApp();
  const isTablet = useIsTabletLayout();
  const isPhone = useIsPhoneLayout();
  return resolveDeviceClass({ isDesktop, isTablet, isPhone });
}
