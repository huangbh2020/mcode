/**
 * Icon adapter layer.
 *
 * Primary:  @tabler/icons-react  (all general-purpose icons)
 * Fallback: react-icons         (Tabler-uncovered sets: Phosphor, Remix, brand icons)
 *
 * Convention:
 *   - Tabler icons are re-exported under their original PascalCase name (e.g. IconX).
 *   - Commonly used icons get a shorthand alias (e.g. XIcon = IconX) for brevity.
 *   - react-icons icons are prefixed per set: Pi*, Ri*, Si*, Vsc*.
 *
 * Usage in components:
 *   import { IconX, IconSettings, IconBolt } from "@renderer/lib/icons.js";
 *   <IconX size={16} className="text-content-muted" />
 */

/* ───────── Tabler icons (primary) ───────── */
export type { IconProps as TablerIconProps } from "@tabler/icons-react";

export {
  // Actions
  IconX,
  IconCheck,
  IconPlus,
  IconMinus,
  IconEdit,
  IconTrash,
  IconCopy,
  IconSearch,
  IconFilter,
  IconDownload,
  IconUpload,
  IconRefresh,
  IconZoomIn,
  IconZoomOut,
  IconRotateClockwise,
  IconArrowBackUp,
  IconEraser,
  IconShare,
  IconSend,
  IconSend2,
  IconArchive,
  IconPin,
  IconPinFilled,
  IconPinnedFilled,
  IconFocus,
  // Navigation
  IconChevronDown,
  IconChevronUp,
  IconChevronLeft,
  IconChevronRight,
  IconArrowRight,
  IconArrowLeft,
  IconArrowDownLeft,
  IconArrowUp,
  IconArrowDown,
  IconArrowsExchange,
  IconArrowsMaximize,
  IconArrowsMinimize,
  IconMenu2,
  IconLayoutGrid,
  IconHome,
  IconDots,
  IconDotsVertical,
  // Status / feedback
  IconInfoCircle,
  IconAlertCircle,
  IconCircle,
  IconMessageChatbot,
  IconQuote,
  IconAlertTriangle,
  IconCircleCheck,
  IconCircleXFilled,
  IconLoader2,
  IconActivity,
  // Media / content
  IconPlayerPlay,
  IconVideo,
  IconPlayerStop,
  IconPlayerPause,
  IconPlayerSkipForward,
  IconBolt,
  IconStar,
  IconTools,
  IconPrompt,
  IconStethoscope,
  IconHeart,
  IconEye,
  IconEyeOff,
  IconCode,
  IconTerminal2,
  IconTerminal,
  IconFile,
  IconFileText,
  IconPackage,
  IconPuzzle,
  IconFilePlus,
  IconFileSearch,
  IconFileImport,
  IconFileZip,
  IconPhoto,
  IconPhotoOff,
  IconFileCode,
  IconFileCode2,
  IconFileSettings,
  IconFileUnknown,
  IconFileDatabase,
  IconFileSpreadsheet,
  IconTextScan2,
  // File-type icons (Tabler's colored filetype set). Used by the shared
  // fileIcon helper in lib/fileIcon.ts for per-extension file icons across the
  // file tree, editor tabs, and editor toolbar.
  IconFileTypeBmp,
  IconFileTypeCss,
  IconFileTypeCsv,
  IconFileTypeDoc,
  IconFileTypeDocx,
  IconFileTypeHtml,
  IconFileTypeJpg,
  IconFileTypeJs,
  IconFileTypeJsx,
  IconFileTypePdf,
  IconFileTypePhp,
  IconFileTypePng,
  IconFileTypePpt,
  IconFileTypeRs,
  IconFileTypeSql,
  IconFileTypeSvg,
  IconFileTypeTs,
  IconFileTypeTsx,
  IconFileTypeTxt,
  IconFileTypeVue,
  IconFileTypeXls,
  IconFileTypeXml,
  IconFileTypeZip,
  // Language / ecosystem brand icons for file types without a dedicated
  // IconFileType* (e.g. python, go, docker). Note: no IconBrandJava /
  // IconBrandMarkdown in this tabler version - those extensions fall back to
  // IconFile / IconFileText in the helper.
  IconBrandPython,
  IconBrandGolang,
  IconBrandKotlin,
  IconBrandCpp,
  IconBrandCSharp,
  IconBrandSwift,
  IconBrandDocker,
  IconBrandGit,
  IconBrandSass,
  IconBrandOpenai,
  IconNotebook,
  IconClipboard,
  IconClipboardText,
  IconPaperclip,
  IconFolder,
  IconFolderOpen,
  IconFolderPlus,
  IconFolderMinus,
  IconFiles,
  IconGitBranch,
  IconGitCommit,
  IconGitMerge,
  IconGitFork,
  IconGitPullRequest,
  IconBrandGithub,
  IconArrowsSplit,
  IconFileSymlink,
  IconSparkles,
  IconAt,
  IconSlash,
  IconCommand,
  IconDatabase,
  IconCoins,
  IconArrowBarToDown,
  IconArrowBarToUp,
  IconStack2,
  IconStackFilled,
  IconCategoryFilled,
  IconChartBar,
  IconBug,
  IconSpeakerphone,
  IconCalendarStats,
  // Editing / actions
  IconPencil,
  IconReplace,
  IconRocket,
  // Communication
  IconMessage,
  IconMessageCircle,
  IconMessagePlus,
  IconMessages,
  IconMail,
  IconBell,
  IconSettings,
  IconUser,
  IconUsers,
  IconHelpCircle,
  IconQuestionMark,
  // Voice input
  IconMicrophone,
  IconMicrophoneFilled,
  IconMicrophoneOff,
  IconWaveSine,
  IconCircleFilled,
  // Layout / window
  IconLayoutNavbar,
  IconLayoutSidebarLeftExpand,
  IconLayoutSidebarRightExpand,
  IconLayoutSidebarRight,
  IconLayoutBottombar,
  IconLayoutColumns,
  IconColumns3,
  IconMaximize,
  IconMinimize,
  IconExternalLink,
  IconLogout,
  IconGripHorizontal,
  IconGripVertical,
  // Objects
  IconKey,
  IconKeyboard,
  IconHandMove,
  IconLink,
  IconUnlink,
  IconLock,
  IconLockOpen,
  IconClock,
  IconCalendar,
  IconHash,
  IconTag,
  IconTags,
  IconBookmark,
  IconBook,
  IconFlask,
  IconPalette,
  IconBrush,
  IconDeviceFloppy,
  IconSelector,
  IconAdjustmentsHorizontal,
  IconList,
  IconListDetails,
  IconListTree,
  IconInbox,
  IconListCheck,
  IconSquare,
  IconLanguage,
  IconGlobe,
  IconWorldWww,
  IconWorld,
  IconWorldSearch,
  // Connectivity / relay
  IconWifi,
  IconPlugConnected,
  IconServer,
  IconSun,
  IconMoon,
  // Search toggles
  IconLetterCase,
  // Appearance (font settings)
  IconTypography,
  // Status-capsule icons
  IconHexagon,
  IconRobot,
  IconRobotFace,
  IconCpu,
  // Theme picker icons
  IconDeviceDesktop,
  IconDeviceMobile,
  IconDevices,
  // Permission / security
  IconShield,
  IconShieldCheck,
  IconShieldLock,
  IconShieldHalfFilled,
  // Cognition / AI (thinking, brainstorming)
  IconBrain,
  IconBulb,
  // Browser panel: element picker toggle
  IconTarget,
  // "None / not supported" state (e.g. "no model selected" dropdown items)
  IconCircleOff,
  // Markdown WYSIWYG editor formatting & structure icons
  IconBold,
  IconItalic,
  IconStrikethrough,
  IconHighlight,
  IconH1,
  IconH2,
  IconH3,
  IconListNumbers,
  IconBlockquote,
  IconTable,
  IconSeparatorHorizontal,
  IconMathFunction,
  IconSitemap,
  IconArrowForwardUp,
  IconRowInsertBottom,
  IconRowInsertTop,
  IconColumnInsertLeft,
  IconColumnInsertRight,
  IconRowRemove,
  IconColumnRemove,
  IconTableOff,
  IconPilcrow,
  IconCodeDots,
  IconSourceCode,
  IconBook2,
} from "@tabler/icons-react";

/* ───────── Shorthand aliases (commonly used) ───────── */
export { IconX as XIcon } from "@tabler/icons-react";
export { IconCheck as CheckIcon } from "@tabler/icons-react";
export { IconPlus as PlusIcon } from "@tabler/icons-react";
export { IconEdit as EditIcon } from "@tabler/icons-react";
export { IconTrash as TrashIcon } from "@tabler/icons-react";
export { IconCopy as CopyIcon } from "@tabler/icons-react";
export { IconSearch as SearchIcon } from "@tabler/icons-react";
export { IconSettings as SettingsIcon } from "@tabler/icons-react";
export { IconBolt as BoltIcon } from "@tabler/icons-react";
export { IconDots as DotsIcon } from "@tabler/icons-react";
export { IconDotsVertical as DotsVerticalIcon } from "@tabler/icons-react";
export { IconFolder as FolderIcon } from "@tabler/icons-react";
export { IconMessage as MessageIcon } from "@tabler/icons-react";
export { IconCode as CodeIcon } from "@tabler/icons-react";
export { IconTerminal2 as TerminalIcon } from "@tabler/icons-react";
export { IconGlobe as GlobeIcon } from "@tabler/icons-react";
export { IconKey as KeyIcon } from "@tabler/icons-react";
export { IconSun as SunIcon } from "@tabler/icons-react";
export { IconMoon as MoonIcon } from "@tabler/icons-react";
export { IconChevronDown as ChevronDownIcon } from "@tabler/icons-react";
export { IconChevronRight as ChevronRightIcon } from "@tabler/icons-react";
export { IconArrowRight as ArrowRightIcon } from "@tabler/icons-react";
export { IconInfoCircle as InfoIcon } from "@tabler/icons-react";
export { IconAlertTriangle as WarningIcon } from "@tabler/icons-react";
export { IconAlertCircle as AlertIcon } from "@tabler/icons-react";
export { IconLoader2 as SpinnerIcon } from "@tabler/icons-react";
export { IconMenu2 as MenuIcon } from "@tabler/icons-react";
export { IconExternalLink as ExternalLinkIcon } from "@tabler/icons-react";

/* ───────── Inline auxiliary icons (replaces heavy react-icons barrels) ───────── */

import type { IconProps } from "@tabler/icons-react";

function makeGlyphIcon(
  viewBox: string,
  d: string,
  opts?: { fillRule?: "evenodd" | "nonzero"; clipRule?: "evenodd" | "nonzero"; role?: string },
) {
  return function GlyphIcon({ size = 24, className, style, color, ...rest }: IconProps) {
    // Strip Tabler-specific `stroke` prop before forwarding to <svg> so fill-only
    // glyphs stay crisp and match react-icons' rendering.
    const { stroke: _stroke, ...svgProps } = rest;
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox={viewBox}
        width={size}
        height={size}
        fill={color ?? "currentColor"}
        role={opts?.role}
        aria-hidden={opts?.role ? undefined : true}
        className={className}
        style={style}
        {...svgProps}
      >
        <path d={d} fillRule={opts?.fillRule} clipRule={opts?.clipRule} />
      </svg>
    );
  };
}

// Phosphor icons
export const PiSquareSplitHorizontal = makeGlyphIcon(
  "0 0 256 256",
  "M200,40H56A16,16,0,0,0,40,56V200a16,16,0,0,0,16,16H200a16,16,0,0,0,16-16V56A16,16,0,0,0,200,40ZM56,56h64V200H56ZM200,200H136V56h64V200Z",
);

// Remix icons
export const RiApps2Line = makeGlyphIcon(
  "0 0 24 24",
  "M7 11.5C4.51472 11.5 2.5 9.48528 2.5 7C2.5 4.51472 4.51472 2.5 7 2.5C9.48528 2.5 11.5 4.51472 11.5 7C11.5 9.48528 9.48528 11.5 7 11.5ZM7 21.5C4.51472 21.5 2.5 19.4853 2.5 17C2.5 14.5147 4.51472 12.5 7 12.5C9.48528 12.5 11.5 14.5147 11.5 17C11.5 19.4853 9.48528 21.5 7 21.5ZM17 11.5C14.5147 11.5 12.5 9.48528 12.5 7C12.5 4.51472 14.5147 2.5 17 2.5C19.4853 2.5 21.5 4.51472 21.5 7C21.5 9.48528 19.4853 11.5 17 11.5ZM17 21.5C14.5147 21.5 12.5 19.4853 12.5 17C12.5 14.5147 14.5147 12.5 17 12.5C19.4853 12.5 21.5 14.5147 21.5 17C21.5 19.4853 19.4853 21.5 17 21.5ZM7 9.5C8.38071 9.5 9.5 8.38071 9.5 7C9.5 5.61929 8.38071 4.5 7 4.5C5.61929 4.5 4.5 5.61929 4.5 7C4.5 8.38071 5.61929 9.5 7 9.5ZM7 19.5C8.38071 19.5 9.5 18.3807 9.5 17C9.5 15.6193 8.38071 14.5 7 14.5C5.61929 14.5 4.5 15.6193 4.5 17C4.5 18.3807 5.61929 19.5 7 19.5ZM17 9.5C18.3807 9.5 19.5 8.38071 19.5 7C19.5 5.61929 18.3807 4.5 17 4.5C15.6193 4.5 14.5 5.61929 14.5 7C14.5 8.38071 15.6193 9.5 17 9.5ZM17 19.5C18.3807 19.5 19.5 18.3807 19.5 17C19.5 15.6193 18.3807 14.5 17 14.5C15.6193 14.5 14.5 15.6193 14.5 17C14.5 18.3807 15.6193 19.5 17 19.5Z",
);

// Phosphor icons
export const PiRobot = makeGlyphIcon(
  "0 0 256 256",
  "M200,48H136V16a8,8,0,0,0-16,0V48H56A32,32,0,0,0,24,80V192a32,32,0,0,0,32,32H200a32,32,0,0,0,32-32V80A32,32,0,0,0,200,48Zm16,144a16,16,0,0,1-16,16H56a16,16,0,0,1-16-16V80A16,16,0,0,1,56,64H200a16,16,0,0,1,16,16Zm-52-56H92a28,28,0,0,0,0,56h72a28,28,0,0,0,0-56Zm-24,16v24H116V152ZM80,164a12,12,0,0,1,12-12h8v24H92A12,12,0,0,1,80,164Zm84,12h-8V152h8a12,12,0,0,1,0,24ZM72,108a12,12,0,1,1,12,12A12,12,0,0,1,72,108Zm88,0a12,12,0,1,1,12,12A12,12,0,0,1,160,108Z",
);

// Phosphor icons — browser device toolbar rotate (portrait/landscape)
export const PiArrowsClockwise = makeGlyphIcon(
  "0 0 256 256",
  "M224,48V96a8,8,0,0,1-8,8H168a8,8,0,0,1,0-16h28.69L182.06,73.37a79.56,79.56,0,0,0-56.13-23.43h-.45A79.52,79.52,0,0,0,69.59,72.71,8,8,0,0,1,58.41,61.27a96,96,0,0,1,135,.79L208,76.69V48a8,8,0,0,1,16,0ZM186.41,183.29a80,80,0,0,1-112.47-.66L59.31,168H88a8,8,0,0,0,0-16H40a8,8,0,0,0-8,8v48a8,8,0,0,0,16,0V179.31l14.63,14.63A95.43,95.43,0,0,0,130,222.06h.53a95.36,95.36,0,0,0,67.07-27.33,8,8,0,0,0-11.18-11.44Z",
);

// Simple Icons (brands)
export const SiGithub = makeGlyphIcon(
  "0 0 24 24",
  "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12",
  { role: "img" },
);

export const SiClaude = makeGlyphIcon(
  "0 0 24 24",
  "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z",
  { role: "img" },
);

export const SiGoogle = makeGlyphIcon(
  "0 0 24 24",
  "M12.48 10.92v3.28h7.84c-.24 1.84-.853 3.187-1.787 4.133-1.147 1.147-2.933 2.4-6.053 2.4-4.827 0-8.6-3.893-8.6-8.72s3.773-8.72 8.6-8.72c2.6 0 4.507 1.027 5.907 2.347l2.307-2.307C18.747 1.44 16.133 0 12.48 0 5.867 0 .307 5.387.307 12s5.56 12 12.173 12c3.573 0 6.267-1.173 8.373-3.36 2.16-2.16 2.84-5.213 2.84-7.667 0-.76-.053-1.467-.173-2.053H12.48z",
  { role: "img" },
);

// VS Code icons
export const VscMcp = makeGlyphIcon(
  "0 0 16 16",
  "M14.5565 7.87462C14.5385 7.89312 14.5205 7.91112 14.5025 7.92862L8.69849 13.6201C8.62599 13.6906 8.62449 13.8061 8.69499 13.8786C8.69599 13.8801 8.69749 13.8811 8.69849 13.8821L9.89049 15.0516C10.1075 15.2626 10.1125 15.6101 9.90149 15.8276C9.89799 15.8311 9.89449 15.8351 9.89049 15.8386C9.66699 16.0556 9.31199 16.0556 9.08849 15.8386L7.89649 14.6701C7.38949 14.1776 7.37799 13.3671 7.87049 12.8601C7.87899 12.8511 7.88749 12.8426 7.89649 12.8341L13.7005 7.14212C14.352 6.50762 14.3665 5.46512 13.732 4.81362C13.7215 4.80312 13.711 4.79262 13.7005 4.78212L13.667 4.74962C12.998 4.09862 11.9325 4.09762 11.2625 4.74762L6.48099 9.43712L6.47949 9.43862L6.41399 9.50312C6.19049 9.72062 5.83449 9.72062 5.61149 9.50312C5.39449 9.29162 5.38949 8.94462 5.60049 8.72712C5.60399 8.72362 5.60749 8.71962 5.61149 8.71612L10.46 3.96062C11.1105 3.32512 11.123 2.28262 10.4875 1.63212C10.478 1.62212 10.468 1.61262 10.458 1.60262C9.78799 0.950619 8.72099 0.950619 8.05149 1.60262L1.63499 7.89512C1.41149 8.11212 1.05649 8.11212 0.832987 7.89512C0.615987 7.68412 0.610987 7.33662 0.821987 7.11912C0.825487 7.11562 0.828987 7.11162 0.832987 7.10812L7.24999 0.815119C8.36599 -0.271381 10.1445 -0.271381 11.2605 0.815119C11.8905 1.42762 12.189 2.30512 12.063 3.17512C12.9435 3.05012 13.8325 3.34062 14.469 3.96162L14.5025 3.99512C15.5885 5.05162 15.613 6.78812 14.5565 7.87412V7.87462ZM12.8655 6.32212C13.083 6.11062 13.0875 5.76362 12.8765 5.54612C12.873 5.54262 12.8695 5.53862 12.8655 5.53512C12.642 5.31762 12.286 5.31762 12.063 5.53512L7.31699 10.1896C6.64699 10.8416 5.57999 10.8416 4.91049 10.1896C4.25899 9.55512 4.24449 8.51262 4.87899 7.86112C4.88949 7.85062 4.89999 7.84012 4.91049 7.82962L9.65699 3.17512C9.87399 2.96362 9.87899 2.61662 9.66799 2.39912C9.66449 2.39562 9.66099 2.39162 9.65699 2.38812C9.43349 2.17062 9.07749 2.17062 8.85449 2.38812L4.10849 7.04262C3.02249 8.09912 2.99799 9.83562 4.05449 10.9216C4.07249 10.9401 4.09049 10.9581 4.10849 10.9756C5.22499 12.0616 7.00299 12.0616 8.11899 10.9756L12.8655 6.32112V6.32212Z",
  { fillRule: "evenodd", clipRule: "evenodd" },
);

export const McpIcon = VscMcp;

/* ───────── Custom brand marks (not in any icon library) ───────── */

/**
 * Pi (earendil-works/pi) brand mark — the official logo from pi.dev.
 *
 * react-icons / Simple Icons don't carry this brand, so we inline the SVG
 * from pi.dev's logo-auto.svg. It's a blocky "Pi" glyph: a P shape (with an
 * evenodd-cut hole) plus a detached i dot. fill="currentColor" lets the
 * caller tint it via className (e.g. text-accent), matching the <Icon size>
 * convention used everywhere else. viewBox 0 0 800 800 is the original.
 */
/** OpenAI brand mark — react-icons 5.x dropped SiOpenai (removed from
 *  simple-icons), so the glyph is inlined here (monochrome, currentColor),
 *  same pattern as PiBrandIcon. */
export function OpenAIBrandIcon({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="currentColor"
      className={className}
      aria-hidden="true"
    >
      <path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365 2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z" />
    </svg>
  );
}

export function PiBrandIcon({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 800 800"
      width={size}
      height={size}
      fill="currentColor"
      className={className}
      aria-hidden="true"
    >
      <path
        fillRule="evenodd"
        d="M165.29 165.29 H517.36 V400 H400 V517.36 H282.65 V634.72 H165.29 Z M282.65 282.65 V400 H400 V282.65 Z"
      />
      <path d="M517.36 400 H634.72 V634.72 H517.36 Z" />
    </svg>
  );
}
