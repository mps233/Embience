/**
 * Footer 组件
 * 
 * 页脚组件，显示版权信息和其他链接
 */

import { PAGE_GUTTER } from './Layout';

export default function Footer() {
  return (
    <footer className="border-t border-white/10 bg-app-bg">
      {/* 水平边距与正文共用 PAGE_GUTTER，保证页脚文字和页面内容左右对齐 */}
      <div className={`${PAGE_GUTTER} flex items-center justify-between py-8`}>
        <p className="text-sm text-white/40">
          © 2026 Embience
        </p>
        <div className="flex items-center gap-6">
          <a
            href="#"
            className="text-sm text-white/40 transition-colors hover:text-theme"
          >
            关于
          </a>
          <a
            href="#"
            className="text-sm text-white/40 transition-colors hover:text-theme"
          >
            帮助
          </a>
        </div>
      </div>
    </footer>
  );
}
