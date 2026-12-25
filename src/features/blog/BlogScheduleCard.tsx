import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { blogDailyApi, type BlogSchedule, type ScheduleState } from './blogDailyApi';

const STATES: Record<ScheduleState, { label: string; tone: string }> = {
  planned: { label: '예정', tone: '' },
  today: { label: '오늘 생성', tone: 'neutral' },
  late: { label: '아직 안 들어옴', tone: 'bad' },
  ready: { label: '발행 대기', tone: 'neutral' },
  published: { label: '발행 완료', tone: 'good' },
  deleted: { label: '보관함에서 지움', tone: '' },
};
const dateText = (date: string) => new Date(`${date}T00:00:00+09:00`).toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', weekday: 'short' });

/** Claude에 예약한 블로그 자동 생성의 일정과 진행 상태 */
export function BlogScheduleCard({ advertiserId }: { advertiserId: string }) {
  const [schedule, setSchedule] = useState<BlogSchedule | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => { blogDailyApi.schedule().then(setSchedule).catch(() => setFailed(true)); }, []);

  if (failed) return <div className="content-notice">블로그 자동 생성 일정을 불러오지 못했어요.</div>;
  if (!schedule || (advertiserId && schedule.advertiserId !== advertiserId)) return null;
  const [hour, minute] = schedule.time.split(':').map(Number);
  return (
    <section className="content-section">
      <div className="content-section-head">
        <h3>{schedule.title}</h3>
        <span className={`content-status ${schedule.active ? 'good' : ''}`}>{schedule.active ? '진행 중' : '멈춤'}</span>
      </div>
      <p style={{ margin: '0 0 12px', fontSize: 13.5, lineHeight: 1.6 }}>
        {schedule.days} {hour < 12 ? '오전' : '오후'} {hour % 12 || 12}시 {minute}분에 {schedule.perPost}을 Claude가 만들어 제작물 보관함에 넣어요. {dateText(schedule.requestedAt)}에 요청됐어요.
      </p>
      <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {schedule.items.map(item => (
          <li key={`${item.date}-${item.topic}`} style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '10px 0', borderTop: '1px solid #eef2f7', fontSize: 13.5 }}>
            <span style={{ flex: '0 0 74px', color: '#64748b' }}>{dateText(item.date)}</span>
            <span style={{ flex: 1, minWidth: 0 }}>
              {item.projectId ? <Link to={`/production/blog?project=${encodeURIComponent(item.projectId)}`}>{item.title || item.topic}</Link> : item.topic}
            </span>
            <span className={`content-status ${STATES[item.state].tone}`} style={{ flex: 'none' }}>{STATES[item.state].label}</span>
          </li>
        ))}
      </ul>
      <p className="blog26-field-note" style={{ marginTop: 10 }}>날짜나 주제를 바꾸려면 Claude에게 말해 주세요. 아래 설정과는 따로 움직이고, 블로그 월 한도도 쓰지 않아요.</p>
    </section>
  );
}
