import { render, screen } from '@testing-library/react';
import App from './App';

test('관리자 레이아웃과 기본 탭이 렌더링된다', () => {
    render(<App />);
    expect(screen.getByRole('heading', { level: 2, name: '신규 생성' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /생성 기록·최신화/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /매수 자료 생성/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '이미지 생성' })).toBeInTheDocument();
});
