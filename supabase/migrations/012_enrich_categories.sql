-- Migration 012: Expand Knowledge Categories (8 -> 13) with SEO descriptions & sort order

INSERT INTO public.categories (name, slug, description, sort_order, is_active)
VALUES
  (
    'Technology',
    'technology',
    'Software engineering, distributed systems, AI/RAG architecture, vector databases, cybersecurity, and cloud infrastructure.',
    1,
    true
  ),
  (
    'Business',
    'business',
    'SaaS metrics, B2B strategy, unit economics, founder playbooks, operations, and corporate management.',
    2,
    true
  ),
  (
    'Education',
    'education',
    'Learning science, curriculum design, technical pedagogy, spaced repetition, and academic research methods.',
    3,
    true
  ),
  (
    'Personal Finance',
    'personal-finance',
    'Tax planning, portfolio strategy, quantitative investing, retirement compounding, and personal wealth management.',
    4,
    true
  ),
  (
    'Health & Wellness',
    'health-wellness',
    'Evidence-based nutrition, sleep science, preventive medicine, clinical research synthesis, and longevity.',
    5,
    true
  ),
  (
    'Science',
    'science',
    'Physics, chemistry, biology, climate systems, materials science, and reproducible research insights.',
    6,
    true
  ),
  (
    'Engineering & Math',
    'engineering-math',
    'Mechanical, electrical, and civil engineering, control theory, numerical methods, and pure or applied mathematics.',
    7,
    true
  ),
  (
    'Law & Policy',
    'law-policy',
    'AI regulation, GDPR and global data privacy, intellectual property, copyright licensing, contracts, and compliance.',
    8,
    true
  ),
  (
    'History & Society',
    'history-society',
    'Geopolitics, macroeconomics, ethics, philosophy, sociology, world history, and public institutions.',
    9,
    true
  ),
  (
    'Arts & Design',
    'arts-design',
    'UI/UX product design, architecture, technical writing, typography, film, music theory, and visual arts.',
    10,
    true
  ),
  (
    'Food & Cooking',
    'food-cooking',
    'Culinary food science, fermentation techniques, recipe engineering, baking chemistry, and regional traditions.',
    11,
    true
  ),
  (
    'Travel',
    'travel',
    'Regional field guides, visa and immigration briefings, safety advisories, remote-work logistics, and transit planning.',
    12,
    true
  ),
  (
    'Home & Lifestyle',
    'home-lifestyle',
    'Productivity systems, DIY maintenance and repair, gardening, parenting, sustainable living, and household management.',
    13,
    true
  )
ON CONFLICT (slug) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  sort_order = EXCLUDED.sort_order,
  is_active = true;
