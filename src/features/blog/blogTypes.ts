export type BlogBlockType = 'paragraph'|'h2'|'h3'|'image'|'list'|'quote'|'faq'|'cta'|'divider'|'html';
export type BlogBlock = { blockId:string; type:BlogBlockType; title?:string; text?:string; assetId?:string };
export type BlogMedicalReview = {
  required: boolean|null;
  status: 'not-reviewed'|'check-needed'|'preparing'|'submitted'|'revision-requested'|'approved'|'not-required';
  reviewNumber: string;
  reviewedAt: string;
  locked: boolean;
};
export type AutopostBilling = { billable:boolean; plan:'trial'|'paid'; quota_used:number; quota_limit:number; overage:boolean; overage_price_krw:number };
export type AutopostSeat = { id:string; plan:'trial'|'paid'; trial_remaining?:number; status:'active'|'suspended' };
export type AutopostComplianceIssue = { category:string; label:string; law:string; guide:string; matched:string[] };
export type AutopostComplianceResult = { passed:boolean; issues:AutopostComplianceIssue[]; applied?:boolean; reason?:string; contentHash?:string; checkedAt?:string; _projectSnapshot?:string };

export type BlogProject = {
  projectId:string;
  advertiserId:string;
  advertiserName:string;
  industry:string;
  platform:string;
  contentType:string;
  purpose:string;
  primaryKeyword:string;
  secondaryKeywords:string[];
  region:string;
  targetLength:number;
  tone:string;
  referenceText:string;
  options:{style:boolean;advertiserInfo:boolean;photos:boolean;compliance:boolean;seo:boolean;medical:boolean};
  titleOptions:string[];
  selectedTitle:string;
  blocks:BlogBlock[];
  status:'draft'|'writing'|'review'|'revision'|'approved'|'publish-ready'|'published'|'archived';
  complianceStatus:string;
  medicalReview:BlogMedicalReview;
  seoScore:number;
  complianceIssues:ComplianceIssue[];
  assetIds:string[];
  publishStatus:string;
  scheduledAt?:string;
  publishedUrl?:string;
  createdAt:string;
  updatedAt:string;
  // 오토포스트 Pro로 생성한 경우에만 채워집니다.
  billing?:AutopostBilling|null;
  providerDraftId?:string|null;
  tags?:string[];
  metaDescription?:string;
  // 오토포스트 Pro 업종별 규정검수(HOWTOM 자체 사전점검과 별개) 마지막 결과.
  autopostCompliance?:AutopostComplianceResult|null;
  // 오토포스트와 자체 AI가 쓴 초안을 나란히 보관합니다. 지금 본문이 어느 쪽인지는 activeDraft입니다.
  drafts?:Partial<Record<BlogDraftEngine,BlogDraft>>;
  activeDraft?:BlogDraftEngine;
};
export type BlogDraftEngine = 'autopost'|'own';
export type BlogDraft = {titles:string[];title:string;blocks:BlogBlock[];tags:string[];metaDescription:string;billing?:AutopostBilling|null;providerDraftId?:string|null;createdAt:string};
export type BlogStyleProfile = {
  advertiserId:string;
  tone:string;
  rules:string[];
  preferredPhrases:string[];
  prohibitedPhrases:string[];
  cta:string;
  sourceTexts:string[];
  updatedAt?:string;
};
export type BlogAsset = {assetId:string;advertiserId:string;name:string;url:string;tags:string[];caption:string;filePath?:string;createdAt:string;/** 'studio-asset' = 자산 메뉴에서 등록한 이미지 */source?:'studio-asset'};
/** 오토포스트 Pro 요청에 실어 보내는 사진 항목 */
export type PhotoEntry = {id:string|number;tags:string;caption:string;url?:string};
export type ComplianceIssue = {
  id:string;
  severity:'danger'|'warning'|'info';
  category:string;
  phrase:string;
  reason:string;
  suggestion:string;
  blockId?:string;
};
