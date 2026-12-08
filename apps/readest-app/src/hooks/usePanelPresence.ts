import { useEffect, useState } from 'react';

const DEFAULT_PANEL_TRANSITION_MS = 220;

export const usePanelPresence = (
  isVisible: boolean,
  disabled = false,
  durationMs = DEFAULT_PANEL_TRANSITION_MS,
) => {
  const [shouldRender, setShouldRender] = useState(isVisible);
  const [isEntered, setIsEntered] = useState(isVisible);

  useEffect(() => {
    if (disabled) {
      setShouldRender(isVisible);
      setIsEntered(isVisible);
      return;
    }

    if (isVisible) {
      setShouldRender(true);
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setIsEntered(true);
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        if (raf2) window.cancelAnimationFrame(raf2);
      };
    }

    setIsEntered(false);
    const timer = window.setTimeout(() => {
      setShouldRender(false);
    }, durationMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [isVisible, disabled, durationMs]);

  return {
    shouldRender: disabled ? isVisible : shouldRender,
    isEntered: disabled ? isVisible : isEntered,
  };
};
