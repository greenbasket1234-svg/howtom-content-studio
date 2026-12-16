export type AdProjectStatus = 'draft' | 'in-progress' | 'review' | 'completed' | 'archived';

export type AdCopyVariant = {
  variantId: string;
  label: string;
  headline: string;
  description: string;
  body: string;
  cta: string;
};

export type AdImagePlan = {
  visualType: string;
  subject: string;
  background: string;
  mainText: string;
  subText: string;
  ratio: string;
  textRatio: string;
};

export type AdVideoPlan = {
  length: string;
  style: string;
  hook3s: string;
  scenes: string;
  endingCta: string;
};

export type AdSource = {
  kind: 'creative' | 'project';
  id: string;
  channel: string;
  name: string;
  headline: string;
  description: string;
  body: string;
  cta: string;
  thumbnailUrl: string;
  spend: number;
  clicks: number;
  impressions: number;
  conversions: number;
};

/** 유니버스에서 불러오는 매체 소재(최근 N일 합계). */
export type AdSourceCreative = {
  id: string;
  channel: string;
  rawChannel: string;
  name: string;
  campaignName: string;
  headline: string;
  body: string;
  description: string;
  cta: string;
  thumbnailUrl: string;
  mediaType: string;
  spend: number;
  clicks: number;
  impressions: number;
  conversions: number;
  revenue: number;
  cpa: number | null;
  ctr: number | null;
};

export type AdProject = {
  projectId: string;
  title: string;
  advertiserId: string;
  advertiserName: string;
  channel: string;
  objective: string;
  creativeType: string;
  representativeKpi: string;
  target: string;
  keyBenefit: string;
  price: string;
  mandatoryText: string;
  prohibitedText: string;
  landingUrl: string;
  format: string;
  hookType: string;
  hooks: string[];
  copyVariants: AdCopyVariant[];
  imagePlan: AdImagePlan;
  videoPlan: AdVideoPlan;
  referenceIds: string[];
  resultAssetIds: string[];
  status: AdProjectStatus;
  source?: AdSource | null;
  selectedVariantId?: string;
  aiRequest?: string;
  createdAt: string;
  updatedAt: string;
};
