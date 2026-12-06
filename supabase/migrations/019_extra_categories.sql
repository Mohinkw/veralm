-- Migration 019: Add remaining high-demand Knowledge Vault categories (13 -> 16)

INSERT INTO public.categories (name, slug, description, sort_order, is_active)
VALUES
  (
    'Sports & Fitness',
    'sports-fitness',
    'Strength training, endurance physiology, biomechanics, sports analytics, recovery protocols, and athletic coaching.',
    14,
    true
  ),
  (
    'Careers & Workplace',
    'careers-workplace',
    'Technical interviewing, resume and portfolio strategy, compensation negotiation, engineering management, and remote work.',
    15,
    true
  ),
  (
    'Gaming & Entertainment',
    'gaming-entertainment',
    'Game design, graphics and engine architecture, esports analysis, film craft, music production, and interactive media.',
    16,
    true
  )
ON CONFLICT (slug) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  sort_order = EXCLUDED.sort_order,
  is_active = true;
