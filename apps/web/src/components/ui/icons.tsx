// D18, D40 (PR 7i-1): every icon of the app, named for what it means and not for its drawing. This is the only file
// that imports lucide-react, one icon at a time, so the company's own icons (after launch) change this file alone;
// __tests__/static/icons.test.ts keeps it so. An icon is decoration: hidden from a screen reader, because the text or
// the control's accessible name says it. Its color is the text's (currentColor); its size, with `className`.
// License: icons.LICENSE.txt (ISC; MIT for the icons that come from Feather).
import ArrowLeft from "lucide-react/icons/arrow-left";
import ArrowRight from "lucide-react/icons/arrow-right";
import Ban from "lucide-react/icons/ban";
import Briefcase from "lucide-react/icons/briefcase";
import ChartColumn from "lucide-react/icons/chart-column";
import Check from "lucide-react/icons/check";
import ChevronDown from "lucide-react/icons/chevron-down";
import ChevronRight from "lucide-react/icons/chevron-right";
import ChevronsLeft from "lucide-react/icons/chevrons-left";
import ChevronsRight from "lucide-react/icons/chevrons-right";
import CircleDollarSign from "lucide-react/icons/circle-dollar-sign";
import Ellipsis from "lucide-react/icons/ellipsis";
import ExternalLink from "lucide-react/icons/external-link";
import GraduationCap from "lucide-react/icons/graduation-cap";
import House from "lucide-react/icons/house";
import Inbox from "lucide-react/icons/inbox";
import Info from "lucide-react/icons/info";
import KeyRound from "lucide-react/icons/key-round";
import LogOut from "lucide-react/icons/log-out";
import Network from "lucide-react/icons/network";
import Plus from "lucide-react/icons/plus";
import Search from "lucide-react/icons/search";
import Settings from "lucide-react/icons/settings";
import ShieldCheck from "lucide-react/icons/shield-check";
import Sparkles from "lucide-react/icons/sparkles";
import Star from "lucide-react/icons/star";
import UserRound from "lucide-react/icons/user-round";
import Users from "lucide-react/icons/users";
import UsersRound from "lucide-react/icons/users-round";
import X from "lucide-react/icons/x";
import type { ReactElement } from "react";

/**
 * An icon takes its size as Tailwind classes, with a text color among them only when it is not the one of the text
 * around it. It takes no name: TypeScript lets any attribute with a hyphen through, and an aria-label would be dropped
 * without a word, so `never` refuses it.
 */
export type IconComponent = (props: { className: string; "aria-label"?: never }) => ReactElement;

const icon = (Glyph: typeof House, strokeWidth: 1.5 | 2): IconComponent =>
  function Icon({ className }) {
    return <Glyph className={className} strokeWidth={strokeWidth} aria-hidden="true" focusable="false" />;
  };

// The navigation and the header.
export const HomeIcon = icon(House, 1.5);
export const InboxIcon = icon(Inbox, 1.5);
export const EmployeesIcon = icon(Users, 1.5);
export const PersonIcon = icon(UserRound, 1.5);
export const OrgChartIcon = icon(Network, 1.5);
export const AdminCenterIcon = icon(Settings, 1.5);
export const PerformanceIcon = icon(ChartColumn, 1.5);
export const LearningIcon = icon(GraduationCap, 1.5);
export const SkillsIcon = icon(Sparkles, 1.5);
export const MoreIcon = icon(Ellipsis, 1.5);
export const CollapseMenuIcon = icon(ChevronsLeft, 1.5);
export const ExpandMenuIcon = icon(ChevronsRight, 1.5);
/** The cross of the «Más» dialog, as thin as the navigation's icons. */
export const CloseMenuIcon = icon(X, 1.5);
export const SignOutIcon = icon(LogOut, 1.5);
export const SearchIcon = icon(Search, 1.5);

// What a control does.
/** The way back to a list, and the page before. */
export const BackIcon = icon(ArrowLeft, 2);
/** The way into a row, and the page after. */
export const ForwardIcon = icon(ArrowRight, 2);
export const AddIcon = icon(Plus, 2);
export const CloseIcon = icon(X, 2);
/** A section that opens below its control; turned over (rotate-180) while it is open. */
export const ExpandIcon = icon(ChevronDown, 2);
/** A detail that opens; the employee's history turns it down (rotate-90) while it is open. */
export const DetailIcon = icon(ChevronRight, 2);
export const NewWindowIcon = icon(ExternalLink, 1.5);

// What something is, or its state.
export const RolesIcon = icon(ShieldCheck, 1.5);
export const PermissionsIcon = icon(KeyRound, 1.5);
export const GroupsIcon = icon(UsersRound, 1.5);
export const JobIcon = icon(Briefcase, 1.5);
export const PayIcon = icon(CircleDollarSign, 1.5);
/** Filled (fill-current) once it is a favorite. */
export const FavoriteIcon = icon(Star, 1.5);
export const ConfirmedIcon = icon(Check, 2);
export const InfoIcon = icon(Info, 2);
export const DeniedIcon = icon(Ban, 1.5);
