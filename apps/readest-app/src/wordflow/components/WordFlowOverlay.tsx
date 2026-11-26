'use client';

import React, { useEffect } from 'react';
import { useWordFlowStore } from '../store';
import { WordFlowLookupSheet } from './WordFlowLookupSheet';
import { WordFlowSettingsDialog } from './WordFlowSettingsDialog';

export const WordFlowOverlay: React.FC = () => {
  const init = useWordFlowStore((s) => s.init);

  useEffect(() => {
    void init();
  }, [init]);

  return (
    <>
      <WordFlowLookupSheet />
      <WordFlowSettingsDialog />
    </>
  );
};

export default WordFlowOverlay;
