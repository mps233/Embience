import type { ReactNode } from 'react';
import Header from './Header';
import Footer from './Footer';
import { cn } from '@/lib/utils';

/**
 * 全站统一的页面水平安全边距。
 *
 * 所有一级页面、Hero 内容、详情页正文、Footer 都必须引用这一份常量，
 * 否则页面之间切换时正文边界会发生横向跳动（此前 Home 用 px-4~2xl:px-24、
 * Library/Favorites/Search 用 px-8~xl:px-32、MediaDetail 用 container+px-8，
 * 三套规则互不相同）。
 *
 * 用常量而不是 CSS 类，是为了让绝对定位元素（如详情页返回按钮）能复用同一套断点。
 */
export const PAGE_GUTTER = 'px-4 sm:px-6 md:px-8 lg:px-10 xl:px-16 2xl:px-24';

/** 与 PAGE_GUTTER 左边界对齐，供 absolute 定位元素使用 */
export const PAGE_GUTTER_LEFT = 'left-4 sm:left-6 md:left-8 lg:left-10 xl:left-16 2xl:left-24';

/** 与 PAGE_GUTTER 右边界对齐，供 absolute 定位元素使用 */
export const PAGE_GUTTER_RIGHT = 'right-4 sm:right-6 md:right-8 lg:right-10 xl:right-16 2xl:right-24';

/** 为固定在顶部的 Header 预留的高度 */
export const HEADER_OFFSET = 'pt-20';

/**
 * Layout 组件属性
 */
interface LayoutProps {
  children: ReactNode;
  /** 是否显示页脚，默认为 true */
  showFooter?: boolean;
  /**
   * 全出血模式：内容区不再套 PAGE_GUTTER，改由页面自己控制水平边距。
   *
   * 用于需要铺满视口的沉浸式页面（首页 Hero、媒体详情页背景图）——
   * 它们的背景层要横跨整屏，只能由页面内部逐段引用 PAGE_GUTTER。
   */
  bleed?: boolean;
  /** 追加到内容容器上的类名 */
  contentClassName?: string;
}

/**
 * 主布局组件
 *
 * 提供应用的整体布局结构，包含：
 * - Header（顶部导航栏）
 * - 主内容区域（默认自带全站统一 gutter）
 * - Footer（页脚）
 *
 * 统一约定：
 * - 竖向：内容区固定以 HEADER_OFFSET 为 Header 让位，页面不再自己补 pt-20
 * - 横向：默认走 PAGE_GUTTER；沉浸式页面传 bleed，并自行引用 PAGE_GUTTER
 *
 * @example
 * ```tsx
 * // 普通页面：Layout 负责水平边距
 * <Layout>
 *   <YourPageContent />
 * </Layout>
 *
 * // 沉浸式页面：背景全宽，正文自行引用 PAGE_GUTTER
 * <Layout bleed>
 *   <FullBleedHero />
 *   <div className={PAGE_GUTTER}>正文</div>
 * </Layout>
 * ```
 */
export default function Layout({
  children,
  showFooter = true,
  bleed = false,
  contentClassName,
}: LayoutProps) {
  return (
    <div className="flex min-h-screen flex-col bg-app-bg">
      {/* 顶部导航栏 */}
      <Header />

      {/* 主体区域 */}
      <div className="flex flex-1">
        {/* 主内容区域 */}
        <main className="min-w-0 flex-1">
          {/* 内容容器 */}
          <div className={cn('relative', HEADER_OFFSET, !bleed && PAGE_GUTTER, contentClassName)}>
            {children}
          </div>
        </main>
      </div>

      {/* 页脚 */}
      {showFooter && <Footer />}
    </div>
  );
}
