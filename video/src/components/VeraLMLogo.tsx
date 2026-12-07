import React from 'react';
import { Img, staticFile } from 'remotion';

interface VeraLMLogoProps {
  size?: number;
}

export const VeraLMLogo: React.FC<VeraLMLogoProps> = ({ size = 44 }) => {
  return (
    <Img
      src={staticFile('veralm-logo.png')}
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.22),
        objectFit: 'contain',
        flexShrink: 0,
      }}
    />
  );
};
