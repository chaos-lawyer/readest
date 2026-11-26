'use client';

import { BookMarked } from 'lucide-react';
import React, { useEffect } from 'react';
import Button from '@/components/Button';
import { useResponsiveSize } from '@/hooks/useResponsiveSize';
import { useWordFlowStore } from '../store';

const WordFlowToggler: React.FC = () => {
  const iconSize = useResponsiveSize(18);
  const enabled = useWordFlowStore((s) => s.settings.enabled);
  const entriesCount = useWordFlowStore((s) => s.entriesCount);
  const setSettingsOpen = useWordFlowStore((s) => s.setSettingsOpen);
  const init = useWordFlowStore((s) => s.init);

  useEffect(() => {
    void init();
  }, [init]);

  return (
    <Button
      icon={
        <BookMarked
          size={iconSize}
          className={enabled ? 'text-amber-500' : 'text-base-content opacity-60'}
        />
      }
      aria-label='WordFlow'
      label={enabled ? `WordFlow (${entriesCount} 词)` : 'WordFlow (已关闭)'}
      onClick={() => setSettingsOpen(true)}
    />
  );
};

export default WordFlowToggler;
