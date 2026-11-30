import {
  Activity,
  AlertCircle,
  AlertTriangle,
  Aperture,
  Archive,
  ArrowLeft,
  ArrowRight,
  AudioLines,
  BadgeCheck,
  BarChart3,
  BookOpen,
  Bookmark,
  Bot,
  Boxes,
  Braces,
  Brain,
  Bug,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleDot,
  CircleOff,
  Clipboard,
  ClipboardCheck,
  Clock,
  Clock3,
  Code2,
  Columns2,
  Command,
  Compass,
  Copy,
  Cpu,
  Database,
  Diff,
  Download,
  ExternalLink,
  Eye,
  File,
  FileCode,
  FileCode2,
  FileJson,
  FileMinus,
  FilePen,
  FilePlus,
  FileText,
  FileType2,
  Filter,
  FlaskConical,
  Folder,
  FolderGit2,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  Gauge,
  GitBranch,
  GitCompareArrows,
  Github,
  Globe,
  HardDrive,
  HelpCircle,
  History,
  Image,
  Inbox,
  Infinity as InfinityIcon,
  Info,
  KeyRound,
  Layers,
  Layers3,
  LayoutDashboard,
  Link2,
  ListChecks,
  LoaderCircle,
  LockKeyhole,
  LogIn,
  LogOut,
  Menu,
  Mic,
  MinusCircle,
  Monitor,
  Moon,
  MoreHorizontal,
  MoreVertical,
  Network,
  Package,
  Paperclip,
  Pause,
  Pencil,
  PencilLine,
  Play,
  PlugZap,
  Plus,
  PlusCircle,
  RefreshCw,
  Replace,
  RotateCcw,
  RotateCw,
  Save,
  ScrollText,
  Search,
  Send,
  ServerCog,
  Settings,
  Settings2,
  Share2,
  ShieldCheck,
  SkipForward,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Square,
  SquareTerminal,
  Star,
  StepBack,
  StepForward,
  Sun,
  Tablet,
  Tag,
  Terminal,
  ThumbsDown,
  ThumbsUp,
  Timer,
  Trash2,
  Undo2,
  Upload,
  User,
  UserCheck,
  UserX,
  Users,
  Volume2,
  VolumeX,
  Wand2,
  WifiOff,
  Workflow,
  Wrench,
  X,
  ZoomIn,
  type LucideIcon,
} from 'lucide-react';

export interface SemanticIconEntry {
  /** Primary Lucide 24x24 thin-rounded vector icon (static fallback & UI chrome). */
  lucide: LucideIcon;
  /** Optional sanitized Lottie animation ID from src/icons/packs/lottie-mit/ */
  animatedId?: string;
  /** Default animation playback mode when animatedId is used. */
  defaultMode?: 'once' | 'loop';
  /** Human-readable category for the /dev/icons registry. */
  category: 'mode' | 'role' | 'tool' | 'state' | 'chrome' | 'empty' | 'loading';
  /** Description of semantic purpose. */
  description: string;
}

export const SEMANTIC_ICONS = {
  // ---- Modes (5 primary + independent-agent + running variants) ----
  'modes.chat': { lucide: Bot, animatedId: 'activity', defaultMode: 'loop', category: 'mode', description: 'Chat conversation mode' },
  'modes.chat.running': { lucide: Bot, animatedId: 'activity', defaultMode: 'loop', category: 'mode', description: 'Chat actively streaming' },
  'modes.agent': { lucide: Terminal, animatedId: 'terminal', defaultMode: 'loop', category: 'mode', description: 'Normal Agent mode' },
  'modes.agent.running': { lucide: Terminal, animatedId: 'activity', defaultMode: 'loop', category: 'mode', description: 'Normal Agent running' },
  'modes.ruflo': { lucide: Activity, animatedId: 'activity', defaultMode: 'loop', category: 'mode', description: 'Ruflo orchestrated mode' },
  'modes.ruflo.running': { lucide: Activity, animatedId: 'activity', defaultMode: 'loop', category: 'mode', description: 'Ruflo pipeline running' },
  'modes.antigravity': { lucide: Compass, animatedId: 'explore', defaultMode: 'loop', category: 'mode', description: 'Antigravity research & sandbox mode' },
  'modes.antigravity.running': { lucide: Compass, animatedId: 'loading-v3', defaultMode: 'loop', category: 'mode', description: 'Antigravity sandbox running' },
  'modes.eren': { lucide: Sparkles, animatedId: 'cpu', defaultMode: 'loop', category: 'mode', description: 'Eren fast single-agent mode' },
  'modes.eren.running': { lucide: Sparkles, animatedId: 'loading-v2', defaultMode: 'loop', category: 'mode', description: 'Eren actively working' },
  'modes.independent-agent': { lucide: Code2, animatedId: 'loading-v4', defaultMode: 'loop', category: 'mode', description: 'Independent workspace Agent Mode' },
  'modes.independent-agent.running': { lucide: Code2, animatedId: 'loading-v4', defaultMode: 'loop', category: 'mode', description: 'Independent workspace Agent Mode running' },

  // ---- Roles (5) ----
  'roles.planner': { lucide: ListChecks, animatedId: 'book-open', defaultMode: 'loop', category: 'role', description: 'Planner role' },
  'roles.coder': { lucide: Code2, animatedId: 'edit-2', defaultMode: 'loop', category: 'role', description: 'Coder role' },
  'roles.reviewer': { lucide: Eye, animatedId: 'visibility', defaultMode: 'loop', category: 'role', description: 'Reviewer role' },
  'roles.validator': { lucide: ShieldCheck, animatedId: 'shield', defaultMode: 'loop', category: 'role', description: 'Validator role' },
  'roles.fixer': { lucide: Wrench, animatedId: 'settings', defaultMode: 'loop', category: 'role', description: 'Fixer / recovery role' },

  // ---- Tools / Actions (Every action has BOTH a tailored static icon AND animated Lottie icon) ----
  'tools.read': { lucide: BookOpen, animatedId: 'book-open', defaultMode: 'loop', category: 'tool', description: 'Read file' },
  'tools.list': { lucide: FolderOpen, animatedId: 'folder-plus', defaultMode: 'loop', category: 'tool', description: 'List directory or files' },
  'tools.search': { lucide: Search, animatedId: 'search-to-x', defaultMode: 'loop', category: 'tool', description: 'Search code or files' },
  'tools.webSearch': { lucide: Globe, animatedId: 'explore', defaultMode: 'loop', category: 'tool', description: 'Search web or docs' },
  'tools.urlContext': { lucide: Link2, animatedId: 'download-cloud', defaultMode: 'loop', category: 'tool', description: 'Fetch URL context' },
  'tools.edit': { lucide: FilePen, animatedId: 'edit-2', defaultMode: 'loop', category: 'tool', description: 'Edit file' },
  'tools.create': { lucide: FilePlus, animatedId: 'file-plus', defaultMode: 'loop', category: 'tool', description: 'Create new file' },
  'tools.delete': { lucide: Trash2, animatedId: 'trash', defaultMode: 'loop', category: 'tool', description: 'Delete file' },
  'tools.rename': { lucide: PencilLine, animatedId: 'edit-3', defaultMode: 'loop', category: 'tool', description: 'Rename or move file' },
  'tools.command': { lucide: SquareTerminal, animatedId: 'terminal', defaultMode: 'loop', category: 'tool', description: 'Execute shell command' },
  'tools.process': { lucide: Activity, animatedId: 'activity', defaultMode: 'loop', category: 'tool', description: 'Background process' },
  'tools.plan': { lucide: ListChecks, animatedId: 'clipboard', defaultMode: 'loop', category: 'tool', description: 'Update execution plan' },
  'tools.thinking': { lucide: Brain, animatedId: 'cpu', defaultMode: 'loop', category: 'tool', description: 'Model reasoning / thinking' },
  'tools.preview': { lucide: Eye, animatedId: 'visibility', defaultMode: 'loop', category: 'tool', description: 'Preview inspect' },
  'tools.screenshot': { lucide: Camera, animatedId: 'image', defaultMode: 'loop', category: 'tool', description: 'Capture preview screenshot' },
  'tools.test': { lucide: FlaskConical, animatedId: 'checkmark', defaultMode: 'loop', category: 'tool', description: 'Run verification tests' },
  'tools.build': { lucide: Package, animatedId: 'settings-v2', defaultMode: 'loop', category: 'tool', description: 'Run project build or package task' },
  'tools.codeExecution': { lucide: Code2, animatedId: 'cpu', defaultMode: 'loop', category: 'tool', description: 'Execute code in sandbox' },
  'tools.proposal': { lucide: FileCode2, animatedId: 'save', defaultMode: 'loop', category: 'tool', description: 'Prepare file change proposal' },
  'tools.gitStatus': { lucide: GitBranch, animatedId: 'filter', defaultMode: 'loop', category: 'tool', description: 'Inspect repository or Git status' },
  'tools.gitCommit': { lucide: Upload, animatedId: 'upload-cloud', defaultMode: 'loop', category: 'tool', description: 'Stage, commit, or push Git changes' },
  'tools.undo': { lucide: Undo2, animatedId: 'rotate-ccw', defaultMode: 'loop', category: 'tool', description: 'Undo / revert change' },
  'tools.checkpoint': { lucide: History, animatedId: 'archive', defaultMode: 'loop', category: 'tool', description: 'Workspace checkpoint' },
  'tools.diff': { lucide: GitCompareArrows, animatedId: 'copy', defaultMode: 'loop', category: 'tool', description: 'Diff comparison' },
  'tools.approve': { lucide: ShieldCheck, animatedId: 'shield', defaultMode: 'loop', category: 'tool', description: 'Approval boundary' },
  'tools.error': { lucide: CircleAlert, animatedId: 'error', defaultMode: 'once', category: 'tool', description: 'Action error' },
  'tools.done': { lucide: CircleCheck, animatedId: 'checkmark', defaultMode: 'once', category: 'tool', description: 'Action complete' },
  'tools.stop': { lucide: Square, animatedId: 'minus-circle', defaultMode: 'loop', category: 'tool', description: 'Stop action or process' },
  'tools.resume': { lucide: Play, animatedId: 'play-pause', defaultMode: 'loop', category: 'tool', description: 'Resume or continue action' },
  'tools.time': { lucide: Timer, animatedId: 'loading-v3', defaultMode: 'loop', category: 'tool', description: 'Timed / ongoing step' },
  'tools.ask': { lucide: HelpCircle, animatedId: 'help', defaultMode: 'loop', category: 'tool', description: 'Ask user clarifying question' },
  'tools.notes': { lucide: FileText, animatedId: 'file-text', defaultMode: 'loop', category: 'tool', description: 'Update EREN.md project notes' },

  // ---- States (9) ----
  'states.idle': { lucide: Circle, category: 'state', description: 'Idle / ready state' },
  'states.running': { lucide: LoaderCircle, animatedId: 'loading', defaultMode: 'loop', category: 'state', description: 'Active running state' },
  'states.paused': { lucide: Pause, animatedId: 'play-pause', category: 'state', description: 'Paused state' },
  'states.waiting': { lucide: Clock3, animatedId: 'loading-v3', defaultMode: 'loop', category: 'state', description: 'Waiting for approval or input' },
  'states.success': { lucide: CircleCheck, animatedId: 'checkmark', defaultMode: 'once', category: 'state', description: 'Completed successfully' },
  'states.error': { lucide: CircleAlert, animatedId: 'error', defaultMode: 'once', category: 'state', description: 'Error / failed state' },
  'states.warning': { lucide: AlertTriangle, animatedId: 'error', defaultMode: 'once', category: 'state', description: 'Warning state' },
  'states.cancelled': { lucide: CircleOff, animatedId: 'minus-circle', defaultMode: 'once', category: 'state', description: 'Cancelled / stopped state' },
  'states.offline': { lucide: WifiOff, category: 'state', description: 'Offline / disconnected state' },

  // ---- Empty & Loading ----
  empty: { lucide: Inbox, animatedId: 'inbox', defaultMode: 'once', category: 'empty', description: 'Empty workspace / list state' },
  'empty.default': { lucide: Inbox, animatedId: 'inbox', defaultMode: 'once', category: 'empty', description: 'Default empty state' },
  loading: { lucide: LoaderCircle, animatedId: 'loading', defaultMode: 'loop', category: 'loading', description: 'Loading state' },
  'loading.spinner': { lucide: LoaderCircle, animatedId: 'loading', defaultMode: 'loop', category: 'loading', description: 'Loading spinner' },

  // ---- Chrome & Workspace UI ----
  'chrome.send': { lucide: Send, animatedId: 'arrow-up', category: 'chrome', description: 'Send prompt' },
  'chrome.stop': { lucide: Square, animatedId: 'minus-circle', category: 'chrome', description: 'Stop active run' },
  'chrome.retry': { lucide: RefreshCw, animatedId: 'refresh', category: 'chrome', description: 'Retry action' },
  'chrome.copy': { lucide: Copy, animatedId: 'copy', category: 'chrome', description: 'Copy to clipboard' },
  'chrome.copied': { lucide: Check, animatedId: 'checkmark', category: 'chrome', description: 'Copied confirmation' },
  'chrome.clipboard': { lucide: Clipboard, animatedId: 'clipboard', category: 'chrome', description: 'Clipboard action' },
  'chrome.clipboardCheck': { lucide: ClipboardCheck, animatedId: 'checkmark', category: 'chrome', description: 'Clipboard copied' },
  'chrome.close': { lucide: X, animatedId: 'plus-to-x', category: 'chrome', description: 'Close panel or dialog' },
  'chrome.menu': { lucide: Menu, category: 'chrome', description: 'Open navigation menu' },
  'chrome.back': { lucide: ArrowLeft, category: 'chrome', description: 'Navigate back' },
  'chrome.forward': { lucide: ArrowRight, category: 'chrome', description: 'Navigate forward' },
  'chrome.chevronLeft': { lucide: ChevronLeft, category: 'chrome', description: 'Previous / back chevron' },
  'chrome.chevronRight': { lucide: ChevronRight, category: 'chrome', description: 'Next / disclosure chevron' },
  'chrome.chevronUp': { lucide: ChevronUp, category: 'chrome', description: 'Collapse / move up' },
  'chrome.expand': { lucide: ChevronDown, animatedId: 'scroll-down', category: 'chrome', description: 'Expand section' },
  'chrome.collapse': { lucide: ChevronUp, animatedId: 'arrow-up', category: 'chrome', description: 'Collapse section' },
  'chrome.refresh': { lucide: RefreshCw, animatedId: 'refresh', category: 'chrome', description: 'Refresh' },
  'chrome.rotateCw': { lucide: RotateCw, animatedId: 'refresh', category: 'chrome', description: 'Reload / redo' },
  'chrome.rotateCcw': { lucide: RotateCcw, animatedId: 'rotate-ccw', category: 'chrome', description: 'Reset / undo' },
  'chrome.external': { lucide: ExternalLink, category: 'chrome', description: 'Open in external tab' },
  'chrome.attach': { lucide: Paperclip, animatedId: 'paperclip', category: 'chrome', description: 'Attach context' },
  'chrome.settings': { lucide: Settings, animatedId: 'settings', category: 'chrome', description: 'Workspace settings' },
  'chrome.settings2': { lucide: Settings2, animatedId: 'settings-v2', category: 'chrome', description: 'Module configuration' },
  'chrome.theme.dark': { lucide: Moon, category: 'chrome', description: 'Dark theme' },
  'chrome.theme.light': { lucide: Sun, category: 'chrome', description: 'Light theme' },
  'chrome.search': { lucide: Search, animatedId: 'search-to-x', category: 'chrome', description: 'Search input' },
  'chrome.filter': { lucide: Filter, animatedId: 'filter', category: 'chrome', description: 'Filter results' },
  'chrome.sliders': { lucide: SlidersHorizontal, animatedId: 'filter', category: 'chrome', description: 'Filter controls' },
  'chrome.plus': { lucide: Plus, animatedId: 'plus-to-x', category: 'chrome', description: 'Add / create new' },
  'chrome.plusCircle': { lucide: PlusCircle, animatedId: 'plus-circle', category: 'chrome', description: 'Add item' },
  'chrome.minusCircle': { lucide: MinusCircle, animatedId: 'minus-circle', category: 'chrome', description: 'Remove item' },
  'chrome.trash': { lucide: Trash2, animatedId: 'trash-v2', category: 'chrome', description: 'Delete item' },
  'chrome.edit': { lucide: Pencil, animatedId: 'edit', category: 'chrome', description: 'Edit or rename' },
  'chrome.folder': { lucide: Folder, category: 'chrome', description: 'Folder' },
  'chrome.folderOpen': { lucide: FolderOpen, category: 'chrome', description: 'Expanded folder' },
  'chrome.folderPlus': { lucide: FolderPlus, animatedId: 'folder-plus', category: 'chrome', description: 'New folder' },
  'chrome.folderMinus': { lucide: FolderMinus, animatedId: 'folder-minus', category: 'chrome', description: 'Remove folder' },
  'chrome.folderGit': { lucide: FolderGit2, category: 'chrome', description: 'Project repository folder' },
  'chrome.file': { lucide: File, animatedId: 'file-text', category: 'chrome', description: 'File' },
  'chrome.fileCode': { lucide: FileCode2, category: 'chrome', description: 'Source code file' },
  'chrome.fileCodeAlt': { lucide: FileCode, category: 'chrome', description: 'Code file' },
  'chrome.fileText': { lucide: FileText, animatedId: 'file-text', category: 'chrome', description: 'Text / markdown file' },
  'chrome.fileJson': { lucide: FileJson, category: 'chrome', description: 'JSON file' },
  'chrome.fileType': { lucide: FileType2, category: 'chrome', description: 'Document type file' },
  'chrome.filePlus': { lucide: FilePlus, animatedId: 'file-plus', category: 'chrome', description: 'New file' },
  'chrome.fileMinus': { lucide: FileMinus, animatedId: 'file-minus', category: 'chrome', description: 'Delete file' },
  'chrome.branch': { lucide: GitBranch, category: 'chrome', description: 'Git branch' },
  'chrome.lock': { lucide: LockKeyhole, animatedId: 'lock', category: 'chrome', description: 'Protected / locked' },
  'chrome.key': { lucide: KeyRound, animatedId: 'key', category: 'chrome', description: 'Credentials / secrets' },
  'chrome.user': { lucide: User, animatedId: 'user', category: 'chrome', description: 'User account' },
  'chrome.userCheck': { lucide: UserCheck, animatedId: 'user-check', category: 'chrome', description: 'Verified user' },
  'chrome.userX': { lucide: UserX, animatedId: 'user-x', category: 'chrome', description: 'Blocked user' },
  'chrome.users': { lucide: Users, animatedId: 'user', category: 'chrome', description: 'Users & Auth' },
  'chrome.logout': { lucide: LogOut, category: 'chrome', description: 'Sign out' },
  'chrome.login': { lucide: LogIn, category: 'chrome', description: 'Sign in' },
  'chrome.shield': { lucide: ShieldCheck, animatedId: 'shield', category: 'chrome', description: 'Security boundary' },
  'chrome.terminal': { lucide: Terminal, animatedId: 'terminal', category: 'chrome', description: 'Console / terminal' },
  'chrome.database': { lucide: Database, category: 'chrome', description: 'Database' },
  'chrome.storage': { lucide: HardDrive, category: 'chrome', description: 'Storage / disk' },
  'chrome.plug': { lucide: PlugZap, category: 'chrome', description: 'Integrations' },
  'chrome.dashboard': { lucide: LayoutDashboard, category: 'chrome', description: 'Dashboard overview' },
  'chrome.workflows': { lucide: Workflow, category: 'chrome', description: 'Workflows' },
  'chrome.audit': { lucide: ScrollText, animatedId: 'file-text', category: 'chrome', description: 'Audit logs' },
  'chrome.server': { lucide: ServerCog, category: 'chrome', description: 'Control Center / runtime' },
  'chrome.network': { lucide: Network, category: 'chrome', description: 'Network topology' },
  'chrome.activity': { lucide: Activity, animatedId: 'activity', category: 'chrome', description: 'Live activity / resource monitor' },
  'chrome.chart': { lucide: BarChart3, category: 'chrome', description: 'Metrics & charts' },
  'chrome.gauge': { lucide: Gauge, category: 'chrome', description: 'Resource gauge' },
  'chrome.layers': { lucide: Layers, category: 'chrome', description: 'Skills / layers' },
  'chrome.layers3': { lucide: Layers3, category: 'chrome', description: 'Context layers' },
  'chrome.upload': { lucide: Upload, animatedId: 'upload', category: 'chrome', description: 'Upload' },
  'chrome.download': { lucide: Download, animatedId: 'download-v2', category: 'chrome', description: 'Download' },
  'chrome.eye': { lucide: Eye, animatedId: 'visibility', category: 'chrome', description: 'Preview / visibility' },
  'chrome.sparkles': { lucide: Sparkles, category: 'chrome', description: 'Prompt / smart feature' },
  'chrome.compass': { lucide: Compass, animatedId: 'explore', category: 'chrome', description: 'Explore workspace' },
  'chrome.code': { lucide: Code2, category: 'chrome', description: 'Source code' },
  'chrome.braces': { lucide: Braces, category: 'chrome', description: 'JSON / braces' },
  'chrome.save': { lucide: Save, animatedId: 'save', category: 'chrome', description: 'Save changes' },
  'chrome.play': { lucide: Play, animatedId: 'play-pause', category: 'chrome', description: 'Start / play' },
  'chrome.pause': { lucide: Pause, animatedId: 'play-pause', category: 'chrome', description: 'Pause' },
  'chrome.volume2': { lucide: Volume2, category: 'chrome', description: 'Listen / audio playback' },
  'chrome.volumeX': { lucide: VolumeX, category: 'chrome', description: 'Mute / stop audio' },
  'chrome.audioLines': { lucide: AudioLines, category: 'chrome', description: 'Streaming voice synthesis' },
  'chrome.mic': { lucide: Mic, category: 'chrome', description: 'Voice cloning / microphone' },
  'chrome.smartphone': { lucide: Smartphone, category: 'chrome', description: 'Mobile viewport (390px)' },
  'chrome.tablet': { lucide: Tablet, category: 'chrome', description: 'Tablet viewport (768px)' },
  'chrome.monitor': { lucide: Monitor, animatedId: 'airplay', category: 'chrome', description: 'Desktop viewport (1440px)' },
  'chrome.github': { lucide: Github, category: 'chrome', description: 'GitHub brand mark (GitHub contexts only)' },
  'chrome.info': { lucide: Info, animatedId: 'info', category: 'chrome', description: 'Information' },
  'chrome.help': { lucide: HelpCircle, animatedId: 'help', category: 'chrome', description: 'Help' },
  'chrome.moreHorizontal': { lucide: MoreHorizontal, animatedId: 'more-horizontal', category: 'chrome', description: 'More actions' },
  'chrome.moreVertical': { lucide: MoreVertical, animatedId: 'more-vertical', category: 'chrome', description: 'More options' },
  'chrome.bookmark': { lucide: Bookmark, animatedId: 'bookmark', category: 'chrome', description: 'Bookmark' },
  'chrome.image': { lucide: Image, animatedId: 'image', category: 'chrome', description: 'Image asset' },
  'chrome.zoomIn': { lucide: ZoomIn, animatedId: 'zoom-in', category: 'chrome', description: 'Zoom in' },
  'chrome.boxes': { lucide: Boxes, category: 'chrome', description: 'Architecture / modules' },
  'chrome.thumbUp': { lucide: ThumbsUp, animatedId: 'thumb-up', category: 'chrome', description: 'Positive feedback' },
  'chrome.thumbsDown': { lucide: ThumbsDown, animatedId: 'thumbs-down', category: 'chrome', description: 'Negative feedback' },
  'chrome.aperture': { lucide: Aperture, category: 'chrome', description: 'Pix Studio / visual workspace' },
  'chrome.bug': { lucide: Bug, category: 'chrome', description: 'Diagnostics / debug' },
  'chrome.package': { lucide: Package, category: 'chrome', description: 'Dependencies / packages' },
  'chrome.diff': { lucide: Diff, category: 'chrome', description: 'Diff summary' },
  'chrome.columns': { lucide: Columns2, category: 'chrome', description: 'Split layout' },
  'chrome.command': { lucide: Command, category: 'chrome', description: 'Command shortcut' },
  'chrome.replace': { lucide: Replace, category: 'chrome', description: 'Find and replace' },
  'chrome.wand': { lucide: Wand2, category: 'chrome', description: 'Format / polish' },
  'chrome.star': { lucide: Star, category: 'chrome', description: 'Favorite / rating' },
  'chrome.tag': { lucide: Tag, category: 'chrome', description: 'Category tag' },
  'chrome.clock': { lucide: Clock, animatedId: 'loading-v3', defaultMode: 'loop', category: 'chrome', description: 'Duration / time' },
  'chrome.circleDot': { lucide: CircleDot, category: 'chrome', description: 'Active dot' },
  'chrome.link': { lucide: Link2, category: 'chrome', description: 'Link connection' },
  'chrome.globe': { lucide: Globe, animatedId: 'explore', category: 'chrome', description: 'Web / preview URL' },
  'chrome.cpu': { lucide: Cpu, animatedId: 'cpu', category: 'chrome', description: 'Compute / CPU' },
  'chrome.check': { lucide: Check, animatedId: 'checkmark', category: 'chrome', description: 'Check / confirm' },
  'chrome.checkCircle': { lucide: CheckCircle2, animatedId: 'checkmark', category: 'chrome', description: 'Verified / complete' },
  'chrome.badgeCheck': { lucide: BadgeCheck, animatedId: 'checkmark', category: 'chrome', description: 'Verified badge' },
  'chrome.alertCircle': { lucide: AlertCircle, animatedId: 'error', category: 'chrome', description: 'Alert error' },
  'chrome.stepBack': { lucide: StepBack, category: 'chrome', description: 'Step backward' },
  'chrome.stepForward': { lucide: StepForward, category: 'chrome', description: 'Step forward' },
  'chrome.skipForward': { lucide: SkipForward, category: 'chrome', description: 'Skip forward' },
  'chrome.infinity': { lucide: InfinityIcon, animatedId: 'infinity', category: 'chrome', description: 'Continuous loop' },
  'chrome.share': { lucide: Share2, animatedId: 'share', category: 'chrome', description: 'Share' },
} as const satisfies Record<string, SemanticIconEntry>;

export type SemanticIconName = keyof typeof SEMANTIC_ICONS;

export function resolveSemanticIcon(name: string): SemanticIconEntry | undefined {
  return (SEMANTIC_ICONS as Record<string, SemanticIconEntry>)[name];
}

export function resolveToolSemanticIcon(toolOrKind: string): SemanticIconName {
  const name = (toolOrKind ?? '').trim().toLowerCase();
  if (!name) return 'tools.time';
  if (name === 'google_search' || name.includes('web_search')) return 'tools.webSearch';
  if (name === 'url_context' || name.includes('fetch_url') || name === 'web_fetch') return 'tools.urlContext';
  if (name === 'code_execution' || name === 'execute_code' || name.includes('sandbox')) return 'tools.codeExecution';
  if (name === 'create_proposal' || name === 'propose_file_change' || name.includes('proposal')) return 'tools.proposal';
  if (name === 'run_build' || name.includes('build')) return 'tools.build';
  if (name === 'git_stage_proposed_changes' || name === 'git_commit' || name === 'git_push') return 'tools.gitCommit';
  if (name === 'git_inspect' || name === 'git_status' || name === 'git_diff' || name === 'repository_status' || name === 'analyze_repository') return 'tools.gitStatus';
  if (name === 'review_changes') return 'tools.diff';
  if (name === 'run_typecheck' || name === 'inspect_validation_result' || name === 'get_diagnostics' || name.includes('typecheck') || name.includes('validat') || name.includes('test')) return 'tools.test';
  if (name.includes('screenshot')) return 'tools.screenshot';
  if (
    name === 'search_memory' ||
    name === 'save_memory' ||
    name === 'update_memory' ||
    name === 'delete_memory' ||
    name === 'get_project_context' ||
    name === 'update_project_context' ||
    name === 'get_memory_preferences' ||
    name.includes('memory') ||
    name.includes('remember')
  ) {
    return 'tools.thinking';
  }
  if (name === 'cloud_browser' || name === 'preview_interact' || name.includes('preview') || name === 'view' || name === 'review' || name.includes('review')) return 'tools.preview';
  if (name === 'ask_user') return 'tools.ask';
  if (name === 'update_project_notes') return 'tools.notes';
  if (name.includes('process') || name.includes('proc')) return 'tools.process';
  if (name === 'code_outline' || name.includes('read') || name === 'read_file' || name === 'file_context') return 'tools.read';
  if (name.includes('list') || name === 'ls') return 'tools.list';
  if (name === 'find_references' || name.includes('search') || name.includes('grep')) return 'tools.search';
  if (name === 'multi_edit' || name.includes('edit') || name.includes('patch') || name === 'coding') return 'tools.edit';
  if (name.includes('write') || name.includes('create') || name === 'new_file') return 'tools.create';
  if (name.includes('delete') || name.includes('remove') || name === 'rm') return 'tools.delete';
  if (name.includes('rename') || name.includes('move')) return 'tools.rename';
  if (name.includes('command') || name.includes('shell') || name.includes('terminal') || name === 'run_check' || name.startsWith('run')) return 'tools.command';
  if (name.includes('plan')) return 'tools.plan';
  if (name.includes('think') || name.includes('reason')) return 'tools.thinking';
  if (name.includes('undo') || name.includes('revert')) return 'tools.undo';
  if (name.includes('checkpoint') || name === 'history') return 'tools.checkpoint';
  if (name.includes('diff')) return 'tools.diff';
  if (name.includes('approve') || name.includes('permission')) return 'tools.approve';
  if (name.includes('error') || name === 'failed') return 'tools.error';
  if (name === 'done' || name === 'success') return 'tools.done';
  if (name === 'stop' || name === 'kill') return 'tools.stop';
  if (name === 'resume' || name === 'play' || name === 'continue') return 'tools.resume';
  if (name.includes('time') || name === 'timer') return 'tools.time';
  if (name.includes('fix') || name.includes('recover')) return 'roles.fixer';
  return 'tools.process';
}

export const ICON_GAP_LIST: Array<{
  area: string;
  reason: string;
  currentResolution: string;
}> = [
  {
    area: 'Static monochrome SVG pack',
    reason: 'No static SVG zip pack was supplied; only 66 unique MIT Lottie animations were provided.',
    currentResolution: 'Using lucide-react (ISC, Feather-derived 24x24 currentColor strokeWidth=1.5) for static UI chrome + extracted normalized 24x24 SVGs for all 66 Lottie assets.',
  },
  {
    area: 'Custom role avatars (Planner / Coder / Reviewer / Validator / Fixer)',
    reason: 'No bespoke role SVG pack attached.',
    currentResolution: 'Mapped semantically via lucide-react line geometry with animated Lottie counterparts on tools/states.',
  },
  {
    area: 'Mode brand marks (Chat, Agent, Ruflo, Antigravity, Eren)',
    reason: 'Brand logos are intentionally excluded from non-brand semantic slots.',
    currentResolution: 'Mapped to distinct geometric mode icons; AI provider marks remain strictly isolated in ai-brand-icons.tsx.',
  },
];
