import { ImageResponse } from 'next/og';

export const runtime = 'edge';
export const alt = 'VeraLM - The Frontier AI Model Powered by Real Human Knowledge';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

export default function OpenGraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          height: '100%',
          width: '100%',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          padding: '64px 72px',
          background: 'linear-gradient(135deg, #09090b 0%, #18181b 55%, #1e1b4b 100%)',
          color: '#fafafa',
          fontFamily: 'system-ui, -apple-system, sans-serif',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
          <div
            style={{
              width: '56px',
              height: '56px',
              borderRadius: '14px',
              background: '#6366f1',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '30px',
              fontWeight: 800,
              color: '#ffffff',
            }}
          >
            V
          </div>
          <span style={{ fontSize: '32px', fontWeight: 700, letterSpacing: '-0.02em' }}>
            VeraLM
          </span>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', maxWidth: '980px' }}>
          <div style={{ fontSize: '56px', fontWeight: 800, lineHeight: 1.12, letterSpacing: '-0.03em' }}>
            Verified Human-Knowledge AI with Real Citations
          </div>
          <div style={{ fontSize: '26px', color: '#a1a1aa', lineHeight: 1.4 }}>
            Grounded in expert-authored Knowledge Vault articles that pay up to 90% net royalties to human creators.
          </div>
        </div>

        <div style={{ display: 'flex', gap: '28px', fontSize: '20px', color: '#818cf8', fontWeight: 600 }}>
          <span>Knowledge Vault</span>
          <span>•</span>
          <span>Inline Citations</span>
          <span>•</span>
          <span>Creator Royalties</span>
          <span>•</span>
          <span>MCP & Grounding API</span>
        </div>
      </div>
    ),
    { ...size }
  );
}
