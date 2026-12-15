import { albamon } from './albamon.js';
import { albacheon } from './albacheon.js';

// 인증키가 필요한 공식 API. 키 없으면 "미구성"으로 상태에 표시(가짜 데이터 만들지 않음).
const work24 = {
  name: 'work24', label: '고용24(공식 OpenAPI)',
  needsKey: 'WORK24_API_KEY',
  async fetchJobs() { throw new Error('미구현: 고용24 인증키 발급 후 연동 예정'); },
};

export const SOURCES = [albamon, albacheon, work24];
