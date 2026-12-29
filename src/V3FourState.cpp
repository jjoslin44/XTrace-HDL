// -*- mode: C++; c-file-style: "cc-mode" -*-
//*************************************************************************
// DESCRIPTION: Verilator: Four-state simulation by dual-rail lowering
//
// Code available from: https://verilator.org
//
//*************************************************************************
//
// This program is free software; you can redistribute it and/or modify it
// under the terms of either the GNU Lesser General Public License Version 3
// or the Perl Artistic License Version 2.0.
// SPDX-FileCopyrightText: 2026 Wilson Snyder
// SPDX-License-Identifier: LGPL-3.0-only OR Artistic-2.0
//
//*************************************************************************
// V3FourState's Transformations (only with --fourstate; see docs/fourstate-plan.md):
//
// Each four-state module-level packed variable 'v' gets a two-state mask 'v__Vx' of its width,
// a bit set where 'v' is X.  The value rail stays 'v', whose bits under X are don't-care.
//
//   Masks start all ones (X) in an AstInitialStatic before every other.
//   Ports with masks get mask ports, connected on every instance.
//   Value rewrites (first, so masks of the rewritten forms are simply known):
//      a === b   -> (a & ~a__Vx) == (b & ~b__Vx) && a__Vx == b__Vx      (and !==)
//      $isunknown(a) -> |a__Vx
//   Each assignment to a masked variable also assigns its mask, from xOf(rhs) (IEEE 1800-2023
//   11.4), before the value assignment, as xOf reads the old values.
//   if / loop conditions read X as false: cond -> |(cond & ~xOf(cond)).
//   case with an X expression matches no known item: wrapped in if (|xOf(expr)) default.
//   Formatted output (%b %o %h %x %d) of a masked value prints its X digits: the directive
//   becomes %s of (|X ? <digits from the mask> : $sformatf(<directive>, value)).
//
// Runs after V3LiftExpr, so expressions are pure and may be cloned, and before V3Unknown,
// which then converts the remaining four-state types and X constants as before.
//
//*************************************************************************

#include "V3PchAstNoMT.h"  // VL_MT_DISABLED_CODE_UNIT

#include "V3FourState.h"

#include "V3Case.h"
#include "V3Stats.h"
#include "V3Task.h"
#include "V3UniqueNames.h"

#include <algorithm>
#include <cctype>
#include <functional>
#include <unordered_map>
#include <unordered_set>

VL_DEFINE_DEBUG_FUNCTIONS;

namespace {

// Suffix of mask variables; '__V' keeps them out of traces and VPI names
constexpr const char* MASK_SUFFIX = "__Vx";

// Modules, interfaces and packages have masked variables; classes stay two-state
bool hasMasks(const AstNodeModule* modp) {
    if (const AstPackage* const pkgp = VN_CAST(modp, Package)) return !pkgp->isConstPool();
    return VN_IS(modp, Module) || VN_IS(modp, Iface);
}

// Whether values of a type get a mask: packed four-state, or unpacked arrays of those
bool maskableDType(const AstNodeDType* dtp) {
    dtp = dtp->skipRefp();
    while (const AstUnpackArrayDType* const arrayp = VN_CAST(dtp, UnpackArrayDType)) {
        dtp = arrayp->subDTypep()->skipRefp();
    }
    return dtp->isFourstate() && dtp->isIntegralOrPacked();
}

//######################################################################
// Building mask expressions.  A null mask means known (all zeros).

class MaskBuilder final {
    // A mask larger than this, used more than once, is computed once into a temporary, as
    // reusing it in place would double it at every level of an expression
    static constexpr int SHARE_LIMIT = 8;

public:
    // Stores a mask in a temporary, returning a read of it; null if there is no statement
    // context to place the temporary's assignment in
    std::function<AstNodeExpr*(AstNodeExpr*)> m_hoist;

    // A child mask about to be used more than once
    AstNodeExpr* shared(AstNodeExpr* maskp) {
        if (!maskp || !m_hoist || !maskp->isLargerThan(SHARE_LIMIT)) return maskp;
        if (!maskp->dtypep()->skipRefp()->isIntegralOrPacked()) return maskp;
        AstNodeExpr* const refp = m_hoist(maskp);
        return refp ? refp : maskp;
    }

    // The mask variable of a variable, or null
    static AstVar* maskVar(const AstVar* varp) { return VN_CAST(varp->user1p(), Var); }

    // A reference to the mask 'maskp' of the variable 'refp' references, the same way
    static AstNodeVarRef* newMaskRef(const AstNodeVarRef* refp, AstVar* maskp, VAccess access) {
        FileLine* const fl = refp->fileline();
        AstNodeVarRef* newp;
        if (const AstVarXRef* const xrefp = VN_CAST(refp, VarXRef)) {
            // A modport expression names it differently: reach the mask by its own name
            AstVarXRef* const newxp = new AstVarXRef{fl, maskp, xrefp->dotted(), access};
            newxp->inlinedDots(xrefp->inlinedDots());
            newp = newxp;
        } else {
            newp = new AstVarRef{fl, maskp, access};
        }
        newp->classOrPackagep(refp->classOrPackagep());
        return newp;
    }

    static AstNodeExpr* clone(const AstNodeExpr* nodep) {
        return const_cast<AstNodeExpr*>(nodep)->cloneTreePure(false);
    }
    static AstConst* zeros(FileLine* fl, int width) {
        V3Number num{fl, width, 0};
        return new AstConst{fl, num};
    }
    static AstConst* ones(FileLine* fl, int width) {
        V3Number num{fl, width, 0};
        num.setMask(width);
        return new AstConst{fl, num};
    }
    // A value of a mask type, all bits zeros or all ones; an unpacked array is filled
    static AstNodeExpr* newFilled(FileLine* fl, AstNodeDType* dtp, bool allOnes) {
        dtp = dtp->skipRefp();
        if (AstUnpackArrayDType* const arrayp = VN_CAST(dtp, UnpackArrayDType)) {
            return new AstConsArray{fl, arrayp, newFilled(fl, arrayp->subDTypep(), allOnes)};
        }
        return allOnes ? static_cast<AstNodeExpr*>(ones(fl, dtp->width()))
                       : zeros(fl, dtp->width());
    }
    static AstNodeExpr* orM(AstNodeExpr* ap, AstNodeExpr* bp) {
        if (!ap) return bp;
        if (!bp) return ap;
        return new AstOr{ap->fileline(), ap, bp};
    }
    // 1-bit: any bit of the mask set
    static AstNodeExpr* anyX(AstNodeExpr* maskp) {
        if (!maskp) return nullptr;
        if (maskp->width() == 1) return maskp;
        return new AstRedOr{maskp->fileline(), maskp};
    }
    // 1-bit: any bit of either mask set; the masks may differ in width
    static AstNodeExpr* anyX2(AstNodeExpr* ap, AstNodeExpr* bp) {
        if (!ap) return anyX(bp);
        if (!bp) return anyX(ap);
        return new AstLogOr{ap->fileline(), anyX(ap), anyX(bp)};
    }
    // A 1-bit condition spread to width bits
    static AstNodeExpr* spread(FileLine* fl, AstNodeExpr* bitp, int width) {
        if (!bitp) return nullptr;
        if (width == 1) return bitp;
        return new AstCond{fl, bitp, ones(fl, width), zeros(fl, width)};
    }
    // 1-bit: the expression has a bit known to be 1 (it is known true)
    static AstNodeExpr* knownTrue(const AstNodeExpr* valp, AstNodeExpr* maskp) {
        FileLine* const fl = valp->fileline();
        AstNodeExpr* const knownp
            = maskp ? new AstAnd{fl, clone(valp), new AstNot{fl, maskp}} : clone(valp);
        return valp->width() == 1 ? knownp : new AstRedOr{fl, knownp};
    }
    // 1-bit: the expression has a bit known to be 0
    static AstNodeExpr* knownZeroBit(const AstNodeExpr* valp, AstNodeExpr* maskp) {
        FileLine* const fl = valp->fileline();
        AstNodeExpr* knownp = new AstNot{fl, clone(valp)};
        if (maskp) knownp = new AstAnd{fl, knownp, new AstNot{fl, maskp}};
        return valp->width() == 1 ? knownp : new AstRedOr{fl, knownp};
    }

    // The mask of an expression: where its value is X.  Unrecognized expressions, as function
    // calls, are taken as known.
    AstNodeExpr* xOf(const AstNodeExpr* nodep) {
        FileLine* const fl = nodep->fileline();
        const int width = nodep->width();
        if (nodep->user3()) return nullptr;  // Made known here
        // An expression with side effects is not copied into a mask: it reads as known
        if (!VN_IS(nodep, NodeFTaskRef) && !const_cast<AstNodeExpr*>(nodep)->isPure()) {
            return nullptr;
        }
        // Unpacked values: only variables and their elements have masks
        if (!nodep->dtypep()->skipRefp()->isIntegralOrPacked() && !VN_IS(nodep, NodeVarRef)
            && !VN_IS(nodep, ArraySel)) {
            return nullptr;
        }
        // An operation of unpacked values (as '==' of arrays) is two-state
        if (!VN_IS(nodep, NodeVarRef) && !VN_IS(nodep, ArraySel) && !VN_IS(nodep, NodeFTaskRef)) {
            for (const AstNode* const opp :
                 {nodep->op1p(), nodep->op2p(), nodep->op3p(), nodep->op4p()}) {
                const AstNodeExpr* const exprp = VN_CAST(opp, NodeExpr);
                if (exprp && exprp->dtypep()
                    && !exprp->dtypep()->skipRefp()->isIntegralOrPacked()) {
                    return nullptr;
                }
            }
        }
        if (const AstConst* const constp = VN_CAST(nodep, Const)) {
            const V3Number& num = constp->num();
            if (!num.isFourState()) return nullptr;
            V3Number mask{fl, width, 0};
            for (int i = 0; i < width; ++i) {
                if (num.bitIsXZ(i)) mask.setBit(i, 1);
            }
            return new AstConst{fl, mask};
        }
        if (const AstNodeVarRef* const refp = VN_CAST(nodep, NodeVarRef)) {
            AstVar* const maskp = refp->varp() ? maskVar(refp->varp()) : nullptr;
            return maskp ? newMaskRef(refp, maskp, VAccess::READ) : nullptr;  // May be null
        }
        if (const AstNot* const np = VN_CAST(nodep, Not)) return xOf(np->lhsp());
        if (const AstAnd* const np = VN_CAST(nodep, And)) {
            // X unless a side is a known 0: (Xa | Xb) & (a | Xa) & (b | Xb)
            AstNodeExpr* const xap = shared(xOf(np->lhsp()));
            AstNodeExpr* const xbp = shared(xOf(np->rhsp()));
            if (!xap && !xbp) return nullptr;
            AstNodeExpr* const ap
                = orM(clone(np->lhsp()), xap ? xap->cloneTreePure(false) : nullptr);
            AstNodeExpr* const bp
                = orM(clone(np->rhsp()), xbp ? xbp->cloneTreePure(false) : nullptr);
            return new AstAnd{fl, new AstAnd{fl, orM(xap, xbp), ap}, bp};
        }
        if (const AstOr* const np = VN_CAST(nodep, Or)) {
            // X unless a side is a known 1: (Xa | Xb) & (~a | Xa) & (~b | Xb)
            AstNodeExpr* const xap = shared(xOf(np->lhsp()));
            AstNodeExpr* const xbp = shared(xOf(np->rhsp()));
            if (!xap && !xbp) return nullptr;
            AstNodeExpr* const ap = orM(new AstNot{fl, clone(np->lhsp())},
                                        xap ? xap->cloneTreePure(false) : nullptr);
            AstNodeExpr* const bp = orM(new AstNot{fl, clone(np->rhsp())},
                                        xbp ? xbp->cloneTreePure(false) : nullptr);
            return new AstAnd{fl, new AstAnd{fl, orM(xap, xbp), ap}, bp};
        }
        if (VN_IS(nodep, Xor)) {
            const AstNodeBiop* const np = VN_AS(nodep, NodeBiop);
            return orM(xOf(np->lhsp()), xOf(np->rhsp()));
        }
        if (VN_IS(nodep, Eq) || VN_IS(nodep, Neq)) {
            // X if either side has X, unless known bits already differ
            const AstNodeBiop* const np = VN_AS(nodep, NodeBiop);
            AstNodeExpr* const xap = shared(xOf(np->lhsp()));
            AstNodeExpr* const xbp = shared(xOf(np->rhsp()));
            if (!xap && !xbp) return nullptr;
            AstNodeExpr* const anyp = anyX(orM(xap ? xap->cloneTreePure(false) : nullptr,
                                               xbp ? xbp->cloneTreePure(false) : nullptr));
            AstNodeExpr* diffp = new AstXor{fl, clone(np->lhsp()), clone(np->rhsp())};
            if (xap) diffp = new AstAnd{fl, diffp, new AstNot{fl, xap}};
            if (xbp) diffp = new AstAnd{fl, diffp, new AstNot{fl, xbp}};
            if (diffp->width() > 1) diffp = new AstRedOr{fl, diffp};
            return new AstLogAnd{fl, anyp, new AstLogNot{fl, diffp}};
        }
        if (VN_IS(nodep, EqWild) || VN_IS(nodep, NeqWild)) {
            // The rhs's X and Z bits are wildcards (IEEE 1800-2023 11.4.6); the lhs's X bits
            // elsewhere make it X, unless known bits there already differ
            const AstNodeBiop* const np = VN_AS(nodep, NodeBiop);
            AstNodeExpr* const xap = shared(xOf(np->lhsp()));
            if (!xap) return nullptr;
            AstNodeExpr* const wildp = shared(xOf(np->rhsp()));
            const auto cared = [&](AstNodeExpr* bitsp) -> AstNodeExpr* {
                return wildp ? new AstAnd{fl, bitsp, new AstNot{fl, wildp->cloneTreePure(false)}}
                             : bitsp;
            };
            AstNodeExpr* const anyp = anyX(cared(xap->cloneTreePure(false)));
            AstNodeExpr* diffp = new AstXor{fl, clone(np->lhsp()), clone(np->rhsp())};
            diffp = cared(new AstAnd{fl, diffp, new AstNot{fl, xap}});
            if (diffp->width() > 1) diffp = new AstRedOr{fl, diffp};
            if (wildp) VL_DO_DANGLING(wildp->deleteTree(), wildp);
            return new AstLogAnd{fl, anyp, new AstLogNot{fl, diffp}};
        }
        if (const AstLogNot* const np = VN_CAST(nodep, LogNot)) {
            AstNodeExpr* const xap = shared(xOf(np->lhsp()));
            if (!xap) return nullptr;
            AstNodeExpr* const truep = knownTrue(np->lhsp(), xap->cloneTreePure(false));
            return new AstLogAnd{fl, anyX(xap), new AstLogNot{fl, truep}};
        }
        if (VN_IS(nodep, LogAnd) || VN_IS(nodep, LogOr)) {
            // &&: known false if a side is known false; ||: known true if a side is known true
            const AstNodeBiop* const np = VN_AS(nodep, NodeBiop);
            AstNodeExpr* const xap = shared(xOf(np->lhsp()));
            AstNodeExpr* const xbp = shared(xOf(np->rhsp()));
            if (!xap && !xbp) return nullptr;
            const bool isAnd = VN_IS(nodep, LogAnd);
            const auto decided = [&](const AstNodeExpr* sidep, AstNodeExpr* xp) -> AstNodeExpr* {
                AstNodeExpr* const xc = xp ? xp->cloneTreePure(false) : nullptr;
                if (isAnd) {  // Known false: no known 1 and no X
                    AstNodeExpr* const nonzerop = knownTrue(sidep, xc);
                    AstNodeExpr* const somexp = xp ? anyX(xp->cloneTreePure(false)) : nullptr;
                    return new AstLogNot{fl,
                                         somexp ? new AstLogOr{fl, nonzerop, somexp} : nonzerop};
                }
                return knownTrue(sidep, xc);
            };
            AstNodeExpr* const decidedp
                = new AstLogOr{fl, decided(np->lhsp(), xap), decided(np->rhsp(), xbp)};
            AstNodeExpr* const somep = anyX2(xap, xbp);
            return new AstLogAnd{fl, somep, new AstLogNot{fl, decidedp}};
        }
        if (const AstRedOr* const np = VN_CAST(nodep, RedOr)) {
            AstNodeExpr* const xap = shared(xOf(np->lhsp()));
            if (!xap) return nullptr;
            return new AstLogAnd{fl, anyX(xap->cloneTreePure(false)),
                                 new AstLogNot{fl, knownTrue(np->lhsp(), xap)}};
        }
        if (const AstRedAnd* const np = VN_CAST(nodep, RedAnd)) {
            AstNodeExpr* const xap = shared(xOf(np->lhsp()));
            if (!xap) return nullptr;
            return new AstLogAnd{fl, anyX(xap->cloneTreePure(false)),
                                 new AstLogNot{fl, knownZeroBit(np->lhsp(), xap)}};
        }
        if (VN_IS(nodep, RedXor)) return anyX(xOf(VN_AS(nodep, NodeUniop)->lhsp()));
        if (const AstArraySel* const np = VN_CAST(nodep, ArraySel)) {
            // An unknown index reads all X (IEEE 1800-2023 7.4.6)
            AstNodeExpr* xidxp = nullptr;
            if (AstNodeExpr* const xbitp = xOf(np->bitp())) {
                if (nodep->dtypep()->skipRefp()->isIntegralOrPacked()) {
                    xidxp = spread(fl, anyX(xbitp), width);
                } else {
                    VL_DO_DANGLING(xbitp->deleteTree(), xbitp);
                }
            }
            AstNodeExpr* const xfromp = xOf(np->fromp());
            AstNodeExpr* const selp
                = xfromp ? new AstArraySel{fl, xfromp, clone(np->bitp())} : nullptr;
            return orM(selp, xidxp);
        }
        if (const AstSel* const np = VN_CAST(nodep, Sel)) {
            AstNodeExpr* const xlsbp = xOf(np->lsbp());
            // An unknown index reads all X
            AstNodeExpr* outp = xlsbp ? spread(fl, anyX(xlsbp), width) : nullptr;
            // Bits read past the end of a four-state value are X (IEEE 1800-2023 11.5.1): bit k
            // of the selection when lsb + k >= the width, so '1 << (width - lsb)
            const AstNodeExpr* const lsbp = np->lsbp();
            const int fromWidth = np->fromp()->width();
            const int selWidth = np->widthConst();
            if (np->fromp()->dtypep()->isFourstate()) {
                const AstConst* const constp = VN_CAST(lsbp, Const);
                const uint64_t maxLsb
                    = constp ? (constp->num().mostSetBitP1() <= 62 ? constp->num().toUQuad()
                                                                   : ~0ULL >> 1)
                      : lsbp->width() >= 63 ? ~0ULL >> 1
                                            : (1ULL << lsbp->width()) - 1;
                if (maxLsb + selWidth > static_cast<uint64_t>(fromWidth)) {
                    const int cw = std::max(32, lsbp->width());
                    const auto lsb = [&]() -> AstNodeExpr* {
                        AstNodeExpr* const clonep = clone(lsbp);
                        return clonep->width() < cw ? new AstExtend{fl, clonep, cw} : clonep;
                    };
                    const auto num = [&](uint32_t value) {
                        return new AstConst{fl, V3Number{fl, cw, value}};
                    };
                    AstNodeExpr* const shiftp = new AstShiftL{
                        fl, ones(fl, width),
                        new AstSub{fl, num(static_cast<uint32_t>(fromWidth)), lsb()}, width};
                    outp = orM(outp, new AstCond{fl,
                                                 new AstGte{fl, lsb(),
                                                            num(static_cast<uint32_t>(fromWidth))},
                                                 ones(fl, width), shiftp});
                }
            }
            AstNodeExpr* const xfromp = xOf(np->fromp());
            AstNodeExpr* const selp
                = xfromp ? new AstSel{fl, xfromp, clone(np->lsbp()), selWidth} : nullptr;
            return orM(selp, outp);
        }
        if (const AstConcat* const np = VN_CAST(nodep, Concat)) {
            AstNodeExpr* xap = xOf(np->lhsp());
            AstNodeExpr* xbp = xOf(np->rhsp());
            if (!xap && !xbp) return nullptr;
            if (!xap) xap = zeros(fl, np->lhsp()->width());
            if (!xbp) xbp = zeros(fl, np->rhsp()->width());
            return new AstConcat{fl, xap, xbp};
        }
        if (const AstReplicate* const np = VN_CAST(nodep, Replicate)) {
            AstNodeExpr* const xap = xOf(np->srcp());
            if (!xap) return nullptr;
            AstReplicate* const newp = new AstReplicate{fl, xap, clone(np->countp())};
            newp->dtypeFrom(nodep);
            return newp;
        }
        if (const AstExtend* const np = VN_CAST(nodep, Extend)) {
            AstNodeExpr* const xap = xOf(np->lhsp());
            return xap ? new AstExtend{fl, xap, width} : nullptr;
        }
        if (const AstExtendS* const np = VN_CAST(nodep, ExtendS)) {
            AstNodeExpr* const xap = xOf(np->lhsp());
            return xap ? new AstExtendS{fl, xap, width} : nullptr;
        }
        if (VN_IS(nodep, ShiftL) || VN_IS(nodep, ShiftR) || VN_IS(nodep, ShiftRS)) {
            // An unknown amount makes all X; else the mask shifts with the value
            const AstNodeBiop* const np = VN_AS(nodep, NodeBiop);
            AstNodeExpr* const xnp = xOf(np->rhsp());
            if (xnp) return spread(fl, anyX(xnp), width);
            AstNodeExpr* const xap = xOf(np->lhsp());
            if (!xap) return nullptr;
            if (VN_IS(nodep, ShiftL)) return new AstShiftL{fl, xap, clone(np->rhsp()), width};
            if (VN_IS(nodep, ShiftR)) return new AstShiftR{fl, xap, clone(np->rhsp()), width};
            return new AstShiftRS{fl, xap, clone(np->rhsp()), width};
        }
        if (const AstCond* const np = VN_CAST(nodep, Cond)) {
            AstNodeExpr* const xcp = shared(xOf(np->condp()));
            AstNodeExpr* const xap = shared(xOf(np->thenp()));
            AstNodeExpr* const xbp = shared(xOf(np->elsep()));
            if (!xcp) {
                if (!xap && !xbp) return nullptr;
                return new AstCond{fl, clone(np->condp()), xap ? xap : zeros(fl, width),
                                   xbp ? xbp : zeros(fl, width)};
            }
            // An X condition: X where the branches differ or are X
            AstNodeExpr* const mergedp
                = orM(orM(xap ? xap->cloneTreePure(false) : nullptr,
                          xbp ? xbp->cloneTreePure(false) : nullptr),
                      new AstXor{fl, clone(np->thenp()), clone(np->elsep())});
            AstNodeExpr* const truep = knownTrue(np->condp(), xcp->cloneTreePure(false));
            AstNodeExpr* const condXp
                = new AstLogAnd{fl, anyX(xcp), new AstLogNot{fl, truep->cloneTreePure(false)}};
            AstNodeExpr* const pickedp = new AstCond{fl, truep, xap ? xap : zeros(fl, width),
                                                     xbp ? xbp : zeros(fl, width)};
            return new AstCond{fl, condXp, mergedp, pickedp};
        }
        // Arithmetic and relational operators: any X operand makes all of the result X
        if (VN_IS(nodep, Add) || VN_IS(nodep, Sub) || VN_IS(nodep, Mul) || VN_IS(nodep, MulS)
            || VN_IS(nodep, Div) || VN_IS(nodep, DivS) || VN_IS(nodep, ModDiv)
            || VN_IS(nodep, ModDivS) || VN_IS(nodep, Pow) || VN_IS(nodep, PowSS)
            || VN_IS(nodep, PowSU) || VN_IS(nodep, PowUS) || VN_IS(nodep, Lt) || VN_IS(nodep, LtS)
            || VN_IS(nodep, Lte) || VN_IS(nodep, LteS) || VN_IS(nodep, Gt) || VN_IS(nodep, GtS)
            || VN_IS(nodep, Gte) || VN_IS(nodep, GteS) || VN_IS(nodep, LogEq)
            || VN_IS(nodep, LogIf)) {
            const AstNodeBiop* const np = VN_AS(nodep, NodeBiop);
            return spread(fl, anyX2(xOf(np->lhsp()), xOf(np->rhsp())), width);
        }
        // A call's return mask is set by the call, so is readable after it: only when the call
        // is the whole right-hand side of an assignment (FourStateVisitor::visit(AstNodeAssign))
        if (const AstFuncRef* const np = VN_CAST(nodep, FuncRef)) {
            if (np == m_callRhsp && np->user1p()) {
                return new AstVarRef{fl, VN_AS(np->user1p(), Var), VAccess::READ};
            }
            ++m_assumedKnown;
            return nullptr;
        }
        // Automatic variables and the reset of variables start X
        if (VN_IS(nodep, CReset) && nodep->dtypep()->skipRefp()->isIntegralOrPacked()) {
            return ones(fl, width);
        }
        if (VN_IS(nodep, Negate) || VN_IS(nodep, CountOnes) || VN_IS(nodep, OneHot)
            || VN_IS(nodep, OneHot0)) {
            return spread(fl, anyX(xOf(VN_AS(nodep, NodeUniop)->lhsp())), width);
        }
        ++m_assumedKnown;
        return nullptr;
    }

    VDouble0 m_assumedKnown;  // Expressions taken as known, as not understood
    const AstNodeExpr* m_callRhsp = nullptr;  // A call whose return mask may be read
};

//######################################################################
// Finding the tasks and functions whose four-state arguments get masks: those of modules,
// interfaces and packages, not imported or exported, and only called directly from them

class FourStateTaskScanVisitor final : public VNVisitorConst {
    std::unordered_set<const AstNodeFTask*>& m_tasks;  // The tasks found
    bool m_masked = false;  // In a module with masks
    bool m_calls = false;  // Second pass: removing tasks called from elsewhere
    bool m_inSens = false;  // In a sensitivity list, where calls must stay pure

    static bool eligible(const AstNodeFTask* taskp) {
        if (taskp->dpiImport() || taskp->dpiExport() || taskp->classMethod() || taskp->isVirtual()
            || taskp->pureVirtual() || taskp->isConstructor() || taskp->taskPublic()
            || taskp->isExternProto() || taskp->prototype()) {
            return false;
        }
        bool any = false;
        for (const AstNode* declp = taskp->declsp(); declp; declp = declp->nextp()) {
            const AstVar* const varp = VN_CAST(declp, Var);
            if (!varp || !maskableDType(varp->dtypep())) continue;
            if (varp->isIO() && varp->direction().isInoutOrRef() && !varp->isInout()) {
                return false;  // By reference
            }
            any = true;
        }
        return any;
    }

    void visit(AstNodeModule* nodep) override {
        VL_RESTORER(m_masked);
        m_masked = hasMasks(nodep);
        iterateChildrenConst(nodep);
    }
    void visit(AstNodeFTask* nodep) override {
        if (!m_calls && m_masked && eligible(nodep)) m_tasks.insert(nodep);
        iterateChildrenConst(nodep);
    }
    void visit(AstNodeFTaskRef* nodep) override {
        iterateChildrenConst(nodep);
        if (!m_calls || !nodep->taskp()) return;
        if (!m_masked || m_inSens || !(VN_IS(nodep, FuncRef) || VN_IS(nodep, TaskRef))) {
            m_tasks.erase(nodep->taskp());
        }
    }
    void visit(AstSenItem* nodep) override {
        VL_RESTORER(m_inSens);
        m_inSens = true;
        iterateChildrenConst(nodep);
    }
    void visit(AstNode* nodep) override { iterateChildrenConst(nodep); }

public:
    FourStateTaskScanVisitor(AstNetlist* netlistp, std::unordered_set<const AstNodeFTask*>& tasks)
        : m_tasks{tasks} {
        iterateConst(netlistp);
        m_calls = true;
        iterateConst(netlistp);
    }
};

//######################################################################
// Where the statement being lowered is, to place mask temporaries (MaskBuilder::shared)

class MaskHoister final {
    V3UniqueNames m_names{"__Vxtmp"};

public:
    AstNodeModule* m_modp = nullptr;  // A module, interface or package, else null
    AstNodeFTask* m_ftaskp = nullptr;  // In a task or function: temporaries are local to it
    AstNodeStmt* m_stmtp = nullptr;  // Procedural statement: temporaries are assigned before it
    bool m_continuous = false;  // A continuous context: temporaries get continuous assignments

    AstNodeExpr* hoist(AstNodeExpr* maskp) {
        if (!m_modp || (!m_stmtp && !m_continuous)) return nullptr;
        FileLine* const fl = maskp->fileline();
        AstVar* const varp = new AstVar{fl, m_ftaskp ? VVarType::VAR : VVarType::MODULETEMP,
                                        m_names.get(""), VFlagBitPacked{}, maskp->width()};
        if (m_ftaskp) {
            varp->funcLocal(true);
            varp->lifetime(m_ftaskp->lifetime());
            m_ftaskp->addDeclsp(varp);
        } else {
            varp->noReset(true);
            m_modp->addStmtsp(varp);
        }
        AstVarRef* const wrp = new AstVarRef{fl, varp, VAccess::WRITE};
        if (m_continuous) {
            m_modp->addStmtsp(new AstAlways{new AstAssignW{fl, wrp, maskp}});
        } else {
            m_stmtp->addHereThisAsNext(new AstAssign{fl, wrp, maskp});
        }
        return new AstVarRef{fl, varp, VAccess::READ};
    }
};

//######################################################################
// Value rewrites of four-state comparisons, before masks are built

class FourStateValueVisitor final : public VNVisitor {
    MaskBuilder& m_builder;
    MaskHoister& m_hoister;
    VDouble0 m_statRewrites;

    // a === b, with masks: known values and masks both equal
    AstNodeExpr* caseEqual(AstNodeBiop* nodep) {
        // Unpacked arrays compare their values only
        if (!nodep->lhsp()->dtypep()->skipRefp()->isIntegralOrPacked()) return nullptr;
        FileLine* const fl = nodep->fileline();
        AstNodeExpr* const xap = m_builder.shared(m_builder.xOf(nodep->lhsp()));
        AstNodeExpr* const xbp = m_builder.shared(m_builder.xOf(nodep->rhsp()));
        if (!xap && !xbp) return nullptr;
        const int width = nodep->lhsp()->width();
        const auto known = [&](AstNodeExpr* valp, AstNodeExpr* xp) -> AstNodeExpr* {
            AstNodeExpr* const vp = valp->unlinkFrBack();
            return xp ? new AstAnd{fl, vp, new AstNot{fl, xp->cloneTreePure(false)}} : vp;
        };
        AstNodeExpr* const valuesp
            = new AstEq{fl, known(nodep->lhsp(), xap), known(nodep->rhsp(), xbp)};
        AstNodeExpr* const masksp = new AstEq{fl, xap ? xap : MaskBuilder::zeros(fl, width),
                                              xbp ? xbp : MaskBuilder::zeros(fl, width)};
        return new AstLogAnd{fl, valuesp, masksp};
    }

    void visit(AstEqCase* nodep) override {
        iterateChildren(nodep);
        if (AstNodeExpr* const newp = caseEqual(nodep)) {
            newp->user3(true);  // Known
            nodep->replaceWith(newp);
            VL_DO_DANGLING(pushDeletep(nodep), nodep);
            ++m_statRewrites;
        }
    }
    void visit(AstNeqCase* nodep) override {
        iterateChildren(nodep);
        if (AstNodeExpr* const eqp = caseEqual(nodep)) {
            AstNodeExpr* const newp = new AstLogNot{eqp->fileline(), eqp};
            newp->user3(true);  // Known
            nodep->replaceWith(newp);
            VL_DO_DANGLING(pushDeletep(nodep), nodep);
            ++m_statRewrites;
        }
    }
    void visit(AstIsUnknown* nodep) override {
        iterateChildren(nodep);
        FileLine* const fl = nodep->fileline();
        AstNodeExpr* const xp = m_builder.xOf(nodep->lhsp());
        AstNodeExpr* const newp
            = xp ? MaskBuilder::anyX(xp) : new AstConst{fl, AstConst::BitFalse{}};
        newp->user3(true);  // Known
        nodep->replaceWith(newp);
        VL_DO_DANGLING(pushDeletep(nodep), nodep);
        ++m_statRewrites;
    }
    void visit(AstNodeModule* nodep) override {
        AstNodeModule* const savedModp = m_hoister.m_modp;
        m_hoister.m_modp = VN_IS(nodep, Module) || VN_IS(nodep, Iface) || VN_IS(nodep, Package)
                               ? nodep
                               : nullptr;
        iterateChildren(nodep);
        m_hoister.m_modp = savedModp;
    }
    void visit(AstNodeFTask* nodep) override {
        AstNodeFTask* const savedFTaskp = m_hoister.m_ftaskp;
        m_hoister.m_ftaskp = nodep;
        iterateChildren(nodep);
        m_hoister.m_ftaskp = savedFTaskp;
    }
    void visit(AstNodeStmt* nodep) override {
        AstNodeStmt* const savedStmtp = m_hoister.m_stmtp;
        const bool savedContinuous = m_hoister.m_continuous;
        m_hoister.m_continuous = VN_IS(nodep, AssignW);
        m_hoister.m_stmtp = m_hoister.m_continuous ? nullptr : nodep;
        iterateChildren(nodep);
        m_hoister.m_stmtp = savedStmtp;
        m_hoister.m_continuous = savedContinuous;
    }
    void visit(AstNode* nodep) override { iterateChildren(nodep); }

public:
    FourStateValueVisitor(AstNetlist* nodep, MaskBuilder& builder, MaskHoister& hoister)
        : m_builder{builder}
        , m_hoister{hoister} {
        iterate(nodep);
    }
    ~FourStateValueVisitor() override {
        V3Stats::addStat("FourState, comparisons rewritten", m_statRewrites);
    }
};

//######################################################################
// Mask variables, assignments, control flow and instances

//######################################################################
// Variables written in a way a mask cannot follow: the shapes of targets the lowering masks are
// variables and their bit and element selects; any other write (a slice, a concatenation, a
// system task's output) would leave the mask stale, so its variable is not masked

class FourStateTargetScanVisitor final : public VNVisitorConst {
    std::set<const AstNodeVarRef*> m_okRefs;  // Write references of maskable targets

    static const AstNodeVarRef* baseRef(const AstNode* nodep) {
        if (const AstNodeVarRef* const refp = VN_CAST(nodep, NodeVarRef)) return refp;
        if (const AstSel* const selp = VN_CAST(nodep, Sel)) return baseRef(selp->fromp());
        if (const AstArraySel* const selp = VN_CAST(nodep, ArraySel)) {
            return baseRef(selp->fromp());
        }
        return nullptr;
    }
    std::set<const AstVar*>& m_driven;  // Continuously driven variables
    const std::unordered_set<const AstNodeFTask*>& m_maskedTasks;  // Tasks given mask arguments

    const AstNodeVarRef* target(const AstNode* nodep) {
        const AstNodeVarRef* const refp = baseRef(nodep);
        if (refp) m_okRefs.insert(refp);
        return refp;
    }
    void visit(AstNodeAssign* nodep) override {
        const AstNodeVarRef* const refp = target(nodep->lhsp());
        if (refp && refp->varp() && VN_IS(nodep, AssignW)) m_driven.insert(refp->varp());
        iterateChildrenConst(nodep);
    }
    void visit(AstPin* nodep) override {
        if (nodep->exprp()) {
            const AstNodeVarRef* const refp = target(nodep->exprp());
            if (refp && refp->varp() && nodep->modVarp() && nodep->modVarp()->isWritable()) {
                m_driven.insert(refp->varp());
            }
        }
        iterateChildrenConst(nodep);
    }
    void visit(AstNodeFTaskRef* nodep) override {
        // Only a task given mask arguments carries the mask of an output
        const bool masked = nodep->taskp() && m_maskedTasks.count(nodep->taskp());
        for (AstNode* argp = nodep->argsp(); argp; argp = argp->nextp()) {
            const AstArg* const ap = VN_CAST(argp, Arg);
            if (masked && ap && ap->exprp()) target(ap->exprp());
        }
        iterateChildrenConst(nodep);
    }
    void visit(AstReadMem* nodep) override {
        target(nodep->memp());  // Its mask is cleared
        iterateChildrenConst(nodep);
    }
    void visit(AstNode* nodep) override { iterateChildrenConst(nodep); }

public:
    FourStateTargetScanVisitor(AstNetlist* netlistp, std::set<const AstVar*>& unmaskable,
                               std::set<const AstVar*>& driven,
                               const std::unordered_set<const AstNodeFTask*>& maskedTasks)
        : m_driven{driven}
        , m_maskedTasks{maskedTasks} {
        iterateConst(netlistp);
        netlistp->foreach([&](const AstNodeVarRef* refp) {
            if (refp->varp() && refp->access().isWriteOrRW() && !m_okRefs.count(refp)) {
                unmaskable.insert(refp->varp());
            }
        });
    }
};

class FourStateVisitor final : public VNVisitor {
    // NODE STATE
    //  AstVar::user1p()  -> AstVar*  Mask variable (MaskBuilder::maskVar)
    //  AstFuncRef::user1p() -> AstVar*  Temporary its return mask is written to
    //  AstPin::user2()   -> bool     Mask pin, created here
    //  AstNodeStmt::user2() -> bool  Already lowered: inserting before a statement revisits it
    //  AstSFormatF::user2() -> bool  Already lowered, or made here
    const VNUser1InUse m_inuser1;
    const VNUser2InUse m_inuser2;
    const VNUser3InUse m_inuser3;  // AstNodeExpr: a known result made of masks, as of '==='

    MaskBuilder m_builder;
    MaskHoister m_hoister;
    AstNodeModule* m_modp = nullptr;
    AstNodeFTask* m_ftaskp = nullptr;  // The task or function being visited
    std::unordered_set<const AstNodeFTask*> m_maskedTasks;  // Tasks with mask arguments
    // Connections of the calls to them, as before the mask arguments were added
    std::unordered_map<const AstNodeFTaskRef*, V3TaskConnects> m_connects;
    V3UniqueNames m_callNames{"__Vxcall"};
    VDouble0 m_statMasks;
    VDouble0 m_statAssigns;
    VDouble0 m_statConds;
    VDouble0 m_statUnsupportedLhs;
    VDouble0 m_statDisplays;
    VDouble0 m_statCases;
    VDouble0 m_statEdges;
    VDouble0 m_statCalls;
    // Variables reached in ways a mask cannot follow
    std::set<const AstVar*> m_unmaskable;
    // Variables continuously driven: by an 'assign' or an instance's output
    std::set<const AstVar*> m_driven;

    // Whether a variable gets a mask: a module-level packed four-state variable, not a
    // constant, nor a port driven from outside the model
    bool wantsMask(const AstVar* varp, bool externalPorts) const {
        if (m_unmaskable.count(varp)) return false;
        if (varp->isParam() || (varp->isConst() && !varp->isIO()) || varp->isFuncLocal()
            || varp->isClassMember()) {
            return false;
        }
        if (varp->isIO() && externalPorts) return false;
        if (varp->isIfaceRef() || varp->isIfaceParent()) return false;
        return varp->dtypep() && maskableDType(varp->dtypep());
    }

    // Masks of the arguments, return value and variables of a task or function. The mask
    // arguments follow all other arguments, so connections by position are unchanged.
    void createTaskMasks(AstNodeFTask* taskp) {
        AstNode* insertp = nullptr;  // The last argument
        std::vector<AstVar*> varps;
        for (AstNode* declp = taskp->declsp(); declp; declp = declp->nextp()) {
            AstVar* const varp = VN_CAST(declp, Var);
            if (!varp) continue;
            if (varp->isIO()) insertp = varp;
            if (maskableDType(varp->dtypep())) varps.push_back(varp);
        }
        for (AstVar* const varp : varps) {
            FileLine* const fl = varp->fileline();
            AstVar* const maskp
                = new AstVar{fl, varp->isIO() ? VVarType::PORT : VVarType::VAR,
                             varp->name() + MASK_SUFFIX, newMaskDType(fl, varp->dtypep())};
            maskp->funcLocal(true);
            maskp->lifetime(varp->lifetime());
            if (varp->isIO()) maskp->direction(varp->direction());
            varp->user1p(maskp);
            if (insertp) {
                insertp->addNextHere(maskp);
            } else {
                taskp->declsp()->addHereThisAsNext(maskp);
            }
            insertp = maskp;
            ++m_statMasks;
        }
    }

    // A temporary holding a mask written by a call, where the call is
    AstVar* newCallTemp(FileLine* fl, AstNodeDType* dtypep) {
        AstVar* const varp = new AstVar{fl, m_ftaskp ? VVarType::VAR : VVarType::MODULETEMP,
                                        m_callNames.get(""), dtypep};
        if (m_ftaskp) {
            varp->funcLocal(true);
            varp->lifetime(m_ftaskp->lifetime());
            m_ftaskp->addDeclsp(varp);
        } else {
            varp->noReset(true);
            m_modp->addStmtsp(varp);
        }
        return varp;
    }

    // The type of the mask of a value of the given type: two-state, of the same shape
    static AstNodeDType* newMaskDType(FileLine* fl, AstNodeDType* dtp) {
        dtp = dtp->skipRefp();
        if (AstUnpackArrayDType* const arrayp = VN_CAST(dtp, UnpackArrayDType)) {
            AstNodeDType* const newp = new AstUnpackArrayDType{
                fl, newMaskDType(fl, arrayp->subDTypep()), arrayp->rangep()->cloneTree(false)};
            v3Global.rootp()->typeTablep()->addTypesp(newp);
            return newp;
        }
        return v3Global.rootp()->findBitDType(dtp->width(), dtp->width(), VSigning::UNSIGNED);
    }

    void createMasks(AstNodeModule* modp, bool externalPorts) {
        AstNodeStmt* initsp = nullptr;
        for (AstNode* stmtp = modp->stmtsp(); stmtp; stmtp = stmtp->nextp()) {
            AstVar* const varp = VN_CAST(stmtp, Var);
            if (!varp || !wantsMask(varp, externalPorts)) continue;
            FileLine* const fl = varp->fileline();
            AstVar* const maskp
                = new AstVar{fl, varp->isIO() ? VVarType::PORT : VVarType::MODULETEMP,
                             varp->name() + MASK_SUFFIX, newMaskDType(fl, varp->dtypep())};
            if (varp->isIO()) maskp->direction(varp->direction());
            maskp->noReset(true);
            maskp->trace(varp->isTrace());
            varp->user1p(maskp);
            varp->addNextHere(maskp);
            stmtp = maskp;
            ++m_statMasks;
            // X until assigned; an input is driven by its instance's connection, and a
            // continuously driven variable by its driver, which a constant may fold into
            if (!varp->isNonOutput() && !m_driven.count(varp)) {
                AstAssign* const assp
                    = new AstAssign{fl, new AstVarRef{fl, maskp, VAccess::WRITE},
                                    MaskBuilder::newFilled(fl, maskp->dtypep(), true)};
                initsp = AstNode::addNext(initsp, static_cast<AstNodeStmt*>(assp));
            }
        }
        if (initsp) {
            AstInitialStatic* const initp = new AstInitialStatic{modp->fileline(), initsp};
            if (modp->stmtsp()) {
                modp->stmtsp()->addHereThisAsNext(initp);
            } else {
                modp->addStmtsp(initp);
            }
        }
    }

    // The mask target matching an assignment's target, or null if it has none or is not
    // supported: a variable, or a constant-or-pure select of one
    AstNodeExpr* maskLhs(AstNodeExpr* lhsp) {
        if (AstNodeVarRef* const refp = VN_CAST(lhsp, NodeVarRef)) {
            AstVar* const maskp = refp->varp() ? MaskBuilder::maskVar(refp->varp()) : nullptr;
            return maskp ? MaskBuilder::newMaskRef(refp, maskp, VAccess::WRITE) : nullptr;
        }
        if (AstSel* const selp = VN_CAST(lhsp, Sel)) {
            AstNodeExpr* const fromp = maskLhs(selp->fromp());
            if (!fromp) return nullptr;
            return new AstSel{selp->fileline(), fromp, MaskBuilder::clone(selp->lsbp()),
                              selp->widthConst()};
        }
        if (AstArraySel* const selp = VN_CAST(lhsp, ArraySel)) {
            AstNodeExpr* const fromp = maskLhs(selp->fromp());
            if (!fromp) return nullptr;
            return new AstArraySel{selp->fileline(), fromp, MaskBuilder::clone(selp->bitp())};
        }
        return nullptr;
    }
    static bool targetsMasked(AstNodeExpr* lhsp) {
        bool found = false;
        lhsp->foreach([&](const AstNodeVarRef* refp) {
            if (refp->access().isWriteOrRW() && refp->varp()
                && MaskBuilder::maskVar(refp->varp())) {
                found = true;
            }
        });
        return found;
    }

    // Set where mask temporaries go while lowering a statement's expressions
    void context(AstNodeStmt* stmtp, bool continuous) {
        m_hoister.m_modp = m_modp;
        m_hoister.m_ftaskp = m_ftaskp;
        m_hoister.m_stmtp = continuous ? nullptr : stmtp;
        m_hoister.m_continuous = continuous;
    }

    // Read X as false: cond -> |(cond & ~xOf(cond))
    void knownCondition(AstNodeExpr* condp) {
        AstNodeExpr* const xp = m_builder.xOf(condp);
        if (!xp) return;
        FileLine* const fl = condp->fileline();
        VNRelinker relinker;
        condp->unlinkFrBack(&relinker);
        AstNodeExpr* newp = new AstAnd{fl, condp, new AstNot{fl, xp}};
        if (newp->width() > 1) newp = new AstRedOr{fl, newp};
        relinker.relink(newp);
        ++m_statConds;
    }

    // VISITORS
    void visit(AstNodeModule* nodep) override {
        if (!hasMasks(nodep)) return;
        VL_RESTORER(m_modp);
        m_modp = nodep;
        iterateChildren(nodep);
    }

    void visit(AstNodeAssign* nodep) override {
        if (nodep->user2SetOnce()) return;
        context(nodep, VN_IS(nodep, AssignW));
        iterateChildren(nodep);
        if (!m_modp || !targetsMasked(nodep->lhsp())) return;
        FileLine* const fl = nodep->fileline();
        context(nodep, VN_IS(nodep, AssignW));
        AstNodeExpr* const masklhsp = maskLhs(nodep->lhsp());
        if (!masklhsp) {
            ++m_statUnsupportedLhs;
            return;
        }
        // The return mask of a call is known after it, which is its only effect on the mask
        const bool afterCall = nodep->rhsp()->user1p() && VN_IS(nodep->rhsp(), FuncRef);
        m_builder.m_callRhsp = nodep->rhsp();
        AstNodeExpr* maskrhsp = m_builder.xOf(nodep->rhsp());
        m_builder.m_callRhsp = nullptr;
        if (!maskrhsp) maskrhsp = MaskBuilder::newFilled(fl, masklhsp->dtypep(), false);
        AstNodeAssign* const newp = nodep->cloneType(masklhsp, maskrhsp);
        newp->user2(true);
        ++m_statAssigns;
        if (AstAssignW* const wp = VN_CAST(newp, AssignW)) {
            // A continuous assignment stands in its own process
            m_modp->addStmtsp(new AstAlways{wp});
        } else if (afterCall) {
            nodep->addNextHere(newp);
        } else {
            nodep->addHereThisAsNext(newp);
        }
    }

    void visit(AstIf* nodep) override {
        if (nodep->user2SetOnce()) return;
        context(nodep, false);
        if (m_modp) knownCondition(nodep->condp());
        iterateChildren(nodep);
    }
    void visit(AstLoopTest* nodep) override {
        if (nodep->user2SetOnce()) return;
        context(nodep, false);
        if (m_modp) knownCondition(nodep->condp());
        iterateChildren(nodep);
    }

    // Whether an item matches the case expression, by IEEE 1800-2023 12.5: case compares X and
    // Z exactly (as ===); casez also ignores bits where the item is Z; casex where either is X
    // or Z. 'exprp' and 'exprXp' are the expression and its mask (null if known).
    AstNodeExpr* newCaseMatch(const AstCase* casep, const AstNodeExpr* exprp,
                              const AstNodeExpr* exprXp, const AstNodeExpr* itemp) {
        FileLine* const fl = itemp->fileline();
        const int width = exprp->width();
        AstNodeExpr* const itemXp = m_builder.shared(m_builder.xOf(itemp));
        const auto cloneOr0 = [&](const AstNodeExpr* xp) -> AstNodeExpr* {
            return xp ? MaskBuilder::clone(xp) : MaskBuilder::zeros(fl, width);
        };
        // Bits ignored
        AstNodeExpr* ignorep = nullptr;
        if (casep->casex()) {
            ignorep = MaskBuilder::orM(exprXp ? MaskBuilder::clone(exprXp) : nullptr,
                                       itemXp ? itemXp->cloneTreePure(false) : nullptr);
        } else if (casep->casez()) {
            if (const AstConst* const constp = VN_CAST(itemp, Const)) {
                V3Number zs{fl, width, 0};
                for (int i = 0; i < width; ++i) {
                    if (constp->num().bitIsZ(i)) zs.setBit(i, 1);
                }
                if (!zs.isEqZero()) ignorep = new AstConst{fl, zs};
            }
        }
        const auto cared = [&](AstNodeExpr* bitsp) -> AstNodeExpr* {
            return ignorep ? new AstAnd{fl, bitsp, new AstNot{fl, ignorep->cloneTreePure(false)}}
                           : bitsp;
        };
        // Known bits equal, and, unless ignored, the same bits X
        AstNodeExpr* diffp = new AstXor{fl, MaskBuilder::clone(exprp), MaskBuilder::clone(itemp)};
        if (exprXp) diffp = new AstAnd{fl, diffp, new AstNot{fl, MaskBuilder::clone(exprXp)}};
        if (itemXp) diffp = new AstAnd{fl, diffp, new AstNot{fl, itemXp->cloneTreePure(false)}};
        AstNodeExpr* matchp = new AstEq{fl, cared(diffp), MaskBuilder::zeros(fl, width)};
        if (!casep->casex() && (exprXp || itemXp)) {
            AstNodeExpr* const xdiffp = new AstXor{fl, cloneOr0(exprXp), cloneOr0(itemXp)};
            matchp = new AstLogAnd{fl, matchp,
                                   new AstEq{fl, cared(xdiffp), MaskBuilder::zeros(fl, width)}};
        }
        if (itemXp) VL_DO_DANGLING(itemXp->deleteTree(), itemXp);
        if (ignorep) VL_DO_DANGLING(ignorep->deleteTree(), ignorep);
        return matchp;
    }

    void visit(AstCase* nodep) override {
        if (nodep->user2SetOnce()) return;
        iterateChildren(nodep);
        if (!m_modp) return;
        context(nodep, false);
        // With known items, an X in the expression matches no item but by a 'casex' wildcard,
        // so the case stays, for V3Case's checks and tables, under 'if' it is known
        if (nodep->casex() || (!nodep->caseInside() && itemsHaveX(nodep))) {
            if (wildcardItemsOnly(nodep)) {
                guardCase(nodep);
            } else {
                lowerCase(nodep);
            }
            return;
        }
        AstNodeExpr* const xp = m_builder.xOf(nodep->exprp());
        if (!xp) return;
        // An X expression matches no known item: run the default instead
        FileLine* const fl = nodep->fileline();
        AstNodeStmt* defaultsp = nullptr;
        for (AstCaseItem* itemp = nodep->itemsp(); itemp;
             itemp = VN_AS(itemp->nextp(), CaseItem)) {
            if (itemp->isDefault() && itemp->stmtsp()) {
                defaultsp = itemp->stmtsp()->cloneTree(true);
            }
        }
        VNRelinker relinker;
        nodep->unlinkFrBack(&relinker);
        AstIf* const ifp = new AstIf{fl, MaskBuilder::anyX(xp), defaultsp, nodep};
        ifp->isBoundsCheck(true);  // The X path is no latch of the case (V3Active)
        relinker.relink(ifp);
        ++m_statConds;
    }

    // Whether an item of a case may have X (or Z, a wildcard of 'casez')
    bool itemsHaveX(const AstCase* nodep) {
        for (const AstCaseItem* itemp = nodep->itemsp(); itemp;
             itemp = VN_AS(itemp->nextp(), CaseItem)) {
            for (const AstNode* condp = itemp->condsp(); condp; condp = condp->nextp()) {
                if (AstNodeExpr* const xp = m_builder.xOf(VN_AS(condp, NodeExpr))) {
                    VL_DO_DANGLING(xp->deleteTree(), xp);
                    return true;
                }
            }
        }
        return false;
    }

    // Whether the items of a case are constants or known: then for a known expression the
    // case matches as two-state does, where an X or Z bit of an item never matches in a 'case',
    // nor an X bit in a 'casez', and is a wildcard otherwise (V3Case), as by IEEE 1800-2023 12.5
    bool wildcardItemsOnly(const AstCase* nodep) {
        if (nodep->caseInside()) return false;
        for (const AstCaseItem* itemp = nodep->itemsp(); itemp;
             itemp = VN_AS(itemp->nextp(), CaseItem)) {
            for (const AstNode* condp = itemp->condsp(); condp; condp = condp->nextp()) {
                if (VN_IS(condp, Const)) continue;
                if (AstNodeExpr* const xp = m_builder.xOf(VN_AS(condp, NodeExpr))) {
                    VL_DO_DANGLING(xp->deleteTree(), xp);
                    return false;
                }
            }
        }
        return true;
    }

    // A case of wildcard items: the case stays, for V3Case's checks and tables, for a known
    // expression; an expression with X takes the if-else chain
    void guardCase(AstCase* nodep) {
        AstNodeExpr* const xp = m_builder.xOf(nodep->exprp());
        if (!xp) return;
        AstCase* const copyp = nodep->cloneTree(false);
        // The copies of the items' statements are already lowered
        copyp->foreach([](AstNode* np) {
            if (VN_IS(np, NodeStmt) || VN_IS(np, SFormatF)) np->user2(true);
        });
        bool lowered = false;
        AstNodeStmt* const chainp = caseChain(copyp, lowered);
        VL_DO_DANGLING(pushDeletep(copyp), copyp);
        FileLine* const fl = nodep->fileline();
        VNRelinker relinker;
        nodep->unlinkFrBack(&relinker);
        AstIf* const ifp = new AstIf{fl, MaskBuilder::anyX(xp), chainp, nodep};
        ifp->user2(true);
        ifp->isBoundsCheck(true);  // The X path is no latch of the case (V3Active)
        relinker.relink(ifp);
        ++m_statCases;
    }

    // A case whose expression or items have X: an if-else chain of the items' matches
    void lowerCase(AstCase* nodep) {
        V3Case::caseLint(nodep);  // Its checks, before the case is gone
        bool lowered = false;
        AstNodeStmt* const chainp = caseChain(nodep, lowered);
        if (!lowered) return;
        if (chainp) {
            nodep->replaceWith(chainp);
        } else {
            nodep->unlinkFrBack();
        }
        VL_DO_DANGLING(pushDeletep(nodep), nodep);
        ++m_statCases;
    }

    // The if-else chain of a case's items, moving its statements, or null if it has no X
    AstNodeStmt* caseChain(AstCase* nodep, bool& lowered) {
        const bool anyX = itemsHaveX(nodep);
        AstNodeExpr* const exprXp = m_builder.shared(m_builder.xOf(nodep->exprp()));
        if (!exprXp && !anyX) return nullptr;
        lowered = true;
        AstNodeExpr* const exprp = m_builder.shared(MaskBuilder::clone(nodep->exprp()));
        // Build from the last item, so each 'else' holds the items after it
        std::vector<AstCaseItem*> itemps;
        AstNodeStmt* elsesp = nullptr;
        for (AstCaseItem* itemp = nodep->itemsp(); itemp;
             itemp = VN_AS(itemp->nextp(), CaseItem)) {
            if (itemp->isDefault()) {
                if (itemp->stmtsp()) elsesp = itemp->stmtsp()->unlinkFrBackWithNext();
            } else {
                itemps.push_back(itemp);
            }
        }
        for (auto it = itemps.rbegin(); it != itemps.rend(); ++it) {
            AstCaseItem* const itemp = *it;
            AstNodeExpr* condp = nullptr;
            for (const AstNode* cp = itemp->condsp(); cp; cp = cp->nextp()) {
                AstNodeExpr* const matchp
                    = newCaseMatch(nodep, exprp, exprXp, VN_AS(cp, NodeExpr));
                condp = condp ? new AstLogOr{itemp->fileline(), condp, matchp} : matchp;
            }
            AstNodeStmt* const thensp
                = itemp->stmtsp() ? itemp->stmtsp()->unlinkFrBackWithNext() : nullptr;
            AstIf* const ifp = new AstIf{itemp->fileline(), condp, thensp, elsesp};
            ifp->user2(true);  // Its condition is already two-state
            elsesp = ifp;
        }
        VL_DO_DANGLING(exprp->deleteTree(), exprp);
        if (exprXp) VL_DO_DANGLING(exprXp->deleteTree(), exprXp);
        return elsesp;
    }

    // An edge of a signal with a mask, by IEEE 1800-2023 9.4.2: posedge is 0->1, 0->X or X->1,
    // which is a rising edge of either 'v | X' (0->X, 0->1) or 'v & ~X' (X->1, 0->1); negedge
    // likewise.  Any change of the value or the mask is a change.
    void visit(AstSenItem* nodep) override {
        if (nodep->user2SetOnce()) return;
        iterateChildren(nodep);
        if (!m_modp || !nodep->sensp()) return;
        if (nodep->condp() && !nodep->condp()->isPure()) return;  // Would call it twice
        const AstVarRef* const refp = VN_CAST(nodep->sensp(), VarRef);
        AstVar* const maskp = refp ? MaskBuilder::maskVar(refp->varp()) : nullptr;
        if (!maskp) return;
        FileLine* const fl = nodep->fileline();
        const auto maskRefp
            = [&]() { return MaskBuilder::newMaskRef(refp, maskp, VAccess::READ); };
        AstSenItem* newp;
        if (nodep->edgeType() == VEdgeType::ET_CHANGED
            || nodep->edgeType() == VEdgeType::ET_HYBRID) {
            newp = new AstSenItem{fl, nodep->edgeType(), maskRefp()};
        } else if (nodep->edgeType().anEdge()) {
            AstNodeExpr* const valp = nodep->sensp()->unlinkFrBack();
            nodep->sensp(new AstOr{fl, valp, maskRefp()});
            newp = new AstSenItem{
                fl, nodep->edgeType(),
                new AstAnd{fl, valp->cloneTreePure(false), new AstNot{fl, maskRefp()}}};
        } else {
            return;
        }
        if (nodep->condp()) newp->condp(nodep->condp()->cloneTreePure(false));
        newp->user2(true);
        nodep->addNextHere(newp);
        ++m_statEdges;
    }

    // An argument formatted by a %b %o %h %x %d directive, as a string showing its X digits
    // (IEEE 1800-2023 21.2.1.4): 'x' for a digit all X, 'X' for a digit partly X; or null if it
    // is known
    AstNodeExpr* newXDisplayed(AstNodeExpr* argp, const string& directive, char fmt) {
        if (argp->isDouble() || argp->isString()) return nullptr;
        AstNodeExpr* const xp = m_builder.shared(m_builder.xOf(argp));
        if (!xp) return nullptr;
        FileLine* const fl = argp->fileline();
        const int width = argp->width();
        const auto strp
            = [fl](const string& text) { return new AstConst{fl, AstConst::String{}, text}; };
        AstNodeExpr* digitsp = nullptr;
        int ndigits = 1;
        if (fmt == 'd') {
            AstNodeExpr* const allp = width == 1 ? xp->cloneTreePure(false)
                                                 : new AstRedAnd{fl, xp->cloneTreePure(false)};
            digitsp = new AstCond{fl, allp, strp("x"), strp("X")};
        } else if (m_hoister.m_modp && m_hoister.m_stmtp) {
            // The digits from the runtime, of the value and mask in temporaries, so the call
            // reads variables of any width
            int field = 0;
            if (directive[1] != '0') {
                V3Number allOnes{fl, width, 0};
                allOnes.setMask(width);
                field = static_cast<int>(allOnes.displayed(fl, directive).length());
            }
            // A wide expression is read from a temporary, as the call takes its words
            const auto operand = [&](AstNodeExpr* exprp) {
                return width > 64 && !VN_IS(exprp, NodeVarRef) ? m_hoister.hoist(exprp) : exprp;
            };
            AstNodeExpr* const valRefp = operand(MaskBuilder::clone(argp));
            AstNodeExpr* const maskRefp = operand(xp->cloneTreePure(false));
            AstCExpr* const callp
                = new AstCExpr{fl, AstCExpr::Pure{},
                               std::string{width > 64 ? "VL_XDIGITS_W(" : "VL_XDIGITS_Q("}
                                   + cvtToStr(width) + ", '" + (fmt == 'x' ? 'h' : fmt) + "', "};
            callp->add(valRefp);
            callp->add(", ");
            callp->add(maskRefp);
            callp->add(", " + cvtToStr(field) + ")");
            callp->dtypeSetString();
            AstNodeExpr* const knownp
                = new AstSFormatF{fl, directive, true, MaskBuilder::clone(argp)};
            knownp->user2(true);
            return new AstCond{fl, MaskBuilder::anyX(xp), callp, knownp};
        } else {
            const int digitBits = fmt == 'b' ? 1 : fmt == 'o' ? 3 : 4;
            AstNodeExpr* const valp = m_builder.shared(MaskBuilder::clone(argp));
            ndigits = 0;
            for (int lsb = 0; lsb < width; lsb += digitBits) {
                const int bits = std::min(digitBits, width - lsb);
                AstNodeExpr* const maskp = new AstSel{fl, xp->cloneTreePure(false), lsb, bits};
                AstNodeExpr* const dvalp = new AstSel{fl, valp->cloneTreePure(false), lsb, bits};
                AstNodeExpr* knownp;
                if (fmt == 'b') {
                    knownp = new AstCond{fl, dvalp, strp("1"), strp("0")};
                } else {
                    knownp = new AstSFormatF{fl, std::string{"%"} + fmt, true, dvalp};
                    knownp->user2(true);
                }
                AstNodeExpr* const unknownp
                    = bits == 1 ? static_cast<AstNodeExpr*>(strp("x"))
                                : new AstCond{fl,
                                              new AstEq{fl, maskp->cloneTreePure(false),
                                                        MaskBuilder::ones(fl, bits)},
                                              strp("x"), strp("X")};
                AstNodeExpr* const digitp = new AstCond{
                    fl, new AstNeq{fl, maskp, MaskBuilder::zeros(fl, bits)}, unknownp, knownp};
                digitsp = digitsp ? new AstConcatN{fl, digitp, digitsp} : digitp;
                ++ndigits;
            }
            VL_DO_DANGLING(valp->deleteTree(), valp);
        }
        // Right-justify in the field a known value would take; none for a %0 directive
        if (directive[1] != '0') {
            V3Number allOnes{fl, width, 0};
            allOnes.setMask(width);
            const int field = static_cast<int>(allOnes.displayed(fl, directive).length());
            if (field > ndigits)
                digitsp = new AstConcatN{fl, strp(std::string(field - ndigits, ' ')), digitsp};
        }
        AstNodeExpr* const knownp = new AstSFormatF{fl, directive, true, MaskBuilder::clone(argp)};
        knownp->user2(true);
        return new AstCond{fl, MaskBuilder::anyX(xp), digitsp, knownp};
    }

    void visit(AstSFormatF* nodep) override {
        if (nodep->user2SetOnce()) return;  // Done, or made here
        iterateChildren(nodep);
        if (!m_modp || nodep->exprFormat()) return;
        const string& text = nodep->text();
        string newText;
        AstNodeExpr* argp = nodep->exprsp();
        bool changed = false;
        for (size_t i = 0; i < text.size(); ++i) {
            if (text[i] != '%') {
                newText += text[i];
                continue;
            }
            size_t j = i + 1;
            while (j < text.size() && (std::isdigit(text[j]) || text[j] == '.' || text[j] == '-'))
                ++j;
            if (j >= text.size()) {
                newText += text.substr(i);
                break;
            }
            const string directive = text.substr(i, j - i + 1);
            const char fmt = std::tolower(text[j]);
            i = j;
            if (fmt == '%' || fmt == 'm' || fmt == 'l' || !argp) {  // No argument
                newText += directive;
                continue;
            }
            AstNodeExpr* const nextp = VN_AS(argp->nextp(), NodeExpr);
            AstNodeExpr* const newp
                = (fmt == 'b' || fmt == 'o' || fmt == 'h' || fmt == 'x' || fmt == 'd')
                      ? newXDisplayed(argp, directive, fmt == 'x' ? 'h' : fmt)
                      : nullptr;
            if (newp) {
                argp->replaceWith(newp);
                VL_DO_DANGLING(pushDeletep(argp), argp);
                newText += "%s";
                changed = true;
                ++m_statDisplays;
            } else {
                newText += directive;
            }
            argp = nextp;
        }
        if (changed) nodep->text(newText);
    }

    // $readmem loads known values. Addresses the file does not give keep their values, which this
    // takes as known too.
    void visit(AstReadMem* nodep) override {
        if (nodep->user2SetOnce()) return;
        iterateChildren(nodep);
        if (!m_modp) return;
        if (AstNodeExpr* const masklhsp = maskLhs(nodep->memp())) {
            FileLine* const fl = nodep->fileline();
            nodep->addHereThisAsNext(new AstAssign{
                fl, masklhsp, MaskBuilder::newFilled(fl, masklhsp->dtypep(), false)});
        }
    }

    // Other statements: where mask temporaries go
    void visit(AstNodeStmt* nodep) override {
        if (nodep->user2SetOnce()) return;
        context(nodep, false);
        iterateChildren(nodep);
    }

    void visit(AstNodeFTask* nodep) override {
        VL_RESTORER(m_ftaskp);
        m_ftaskp = nodep;
        iterateChildren(nodep);
        m_hoister.m_ftaskp = nullptr;
    }

    // A call of a task with mask arguments connects them; a function's return mask goes to a
    // temporary read after the call
    void visit(AstNodeFTaskRef* nodep) override {
        iterateChildren(nodep);
        const auto it = m_connects.find(nodep);
        if (it == m_connects.end()) return;
        FileLine* const fl = nodep->fileline();
        context(nullptr, false);  // No temporaries: arguments are evaluated with the call
        for (const V3TaskConnect& conn : it->second) {
            AstVar* const maskPortp = MaskBuilder::maskVar(conn.first);
            if (!maskPortp) continue;
            AstNodeExpr* const argp = conn.second ? conn.second->exprp() : nullptr;
            AstNodeExpr* exprp = nullptr;
            if (conn.first->isWritable()) {
                if (argp) exprp = maskLhs(argp);
                if (!exprp) {
                    AstVar* const sinkp = newCallTemp(fl, maskPortp->dtypep());
                    exprp = new AstVarRef{fl, sinkp, VAccess::WRITE};
                }
            } else {
                if (argp) exprp = m_builder.xOf(argp);
                if (!exprp) exprp = MaskBuilder::newFilled(fl, maskPortp->dtypep(), false);
            }
            nodep->addArgsp(new AstArg{fl, maskPortp->name(), exprp});
        }
        if (AstVar* const fvarp = nodep->taskp()->fvarp()) {
            if (AstVar* const maskPortp = MaskBuilder::maskVar(fvarp)) {
                AstVar* const tempp = newCallTemp(fl, maskPortp->dtypep());
                nodep->addArgsp(
                    new AstArg{fl, maskPortp->name(), new AstVarRef{fl, tempp, VAccess::WRITE}});
                nodep->user1p(tempp);
            }
        }
        ++m_statCalls;
    }

    // A traced variable with a mask: its mask is described right after it, for tracing
    void visit(AstRtmdVar* nodep) override {
        if (!nodep->refp() || nodep->isXMask()) return;
        AstVar* const maskp = MaskBuilder::maskVar(nodep->varp());
        if (!maskp) return;
        FileLine* const fl = nodep->fileline();
        AstRtmdVar* const newp = new AstRtmdVar{
            fl, nodep->name() + MASK_SUFFIX, nodep->typeDescp(),
            VN_AS(MaskBuilder::newMaskRef(nodep->refp(), maskp, VAccess::READ), VarRef)};
        newp->traced(nodep->traced());
        newp->xmask(true);
        nodep->addNextHere(newp);
    }

    void visit(AstCell* nodep) override {
        // Connect the mask port of each port with one
        context(nullptr, true);
        for (AstPin* pinp = nodep->pinsp(); pinp; pinp = VN_AS(pinp->nextp(), Pin)) {
            if (pinp->user2()) continue;
            AstVar* const portp = pinp->modVarp();
            AstVar* const maskPortp = portp ? MaskBuilder::maskVar(portp) : nullptr;
            if (!maskPortp) {
                // An output without a mask drives known values
                AstNodeExpr* const connp = VN_CAST(pinp->exprp(), NodeExpr);
                if (portp && connp && portp->isWritable()) {
                    if (AstNodeExpr* const masklhsp = maskLhs(connp)) {
                        FileLine* const fl = pinp->fileline();
                        m_modp->addStmtsp(new AstAlways{new AstAssignW{
                            fl, masklhsp, MaskBuilder::newFilled(fl, masklhsp->dtypep(), false)}});
                    }
                }
                continue;
            }
            FileLine* const fl = pinp->fileline();
            AstNodeExpr* exprp = nullptr;
            const bool packed = maskPortp->dtypep()->skipRefp()->isIntegralOrPacked();
            const int portWidth = maskPortp->width();
            if (AstNodeExpr* const connp = VN_CAST(pinp->exprp(), NodeExpr)) {
                if (portp->isNonOutput()) {
                    exprp = m_builder.xOf(connp);
                    // A narrower connection is extended with known bits, a wider one cut
                    if (exprp && packed && exprp->width() < portWidth) {
                        exprp = new AstExtend{fl, exprp, portWidth};
                    } else if (exprp && packed && exprp->width() > portWidth) {
                        exprp = new AstSel{fl, exprp, 0, portWidth};
                    }
                    if (!exprp) exprp = MaskBuilder::newFilled(fl, maskPortp->dtypep(), false);
                } else {
                    exprp = maskLhs(connp);  // Null: the output's X is dropped
                    if (exprp && packed && exprp->width() != portWidth) {
                        // Through a temporary of the port's width, then cut or extended
                        AstVar* const tempp = new AstVar{fl, VVarType::MODULETEMP,
                                                         m_callNames.get(""), maskPortp->dtypep()};
                        tempp->noReset(true);
                        m_modp->addStmtsp(tempp);
                        AstNodeExpr* valp = new AstVarRef{fl, tempp, VAccess::READ};
                        if (exprp->width() < portWidth) {
                            valp = new AstSel{fl, valp, 0, exprp->width()};
                        } else {
                            valp = new AstExtend{fl, valp, exprp->width()};
                        }
                        m_modp->addStmtsp(new AstAlways{new AstAssignW{fl, exprp, valp}});
                        exprp = new AstVarRef{fl, tempp, VAccess::WRITE};
                    }
                }
            }
            AstPin* const newp = new AstPin{fl, pinp->pinNum(), maskPortp->name(), exprp};
            newp->modVarp(maskPortp);
            newp->user2(true);
            pinp->addNextHere(newp);
            pinp = newp;
        }
    }

    void visit(AstNode* nodep) override { iterateChildren(nodep); }

public:
    explicit FourStateVisitor(AstNetlist* netlistp) {
        // Ports of the modules the top wrapper instantiates are driven from C++: known
        std::set<const AstNodeModule*> external;
        if (AstNodeModule* const topp = netlistp->topModulep()) {
            topp->foreach([&](const AstCell* cellp) { external.insert(cellp->modp()); });
            external.insert(topp);
        }
        // A modport expression into a nested interface: the mask has no such path
        netlistp->foreach([&](const AstModportVarRef* mrefp) {
            if (mrefp->varp() && mrefp->exprp() && !VN_IS(mrefp->exprp(), VarRef)) {
                m_unmaskable.insert(mrefp->varp());
            }
        });
        // Tasks and functions given mask arguments
        FourStateTaskScanVisitor{netlistp, m_maskedTasks};
        FourStateTargetScanVisitor{netlistp, m_unmaskable, m_driven, m_maskedTasks};
        // Written through a virtual interface, or from a class: classes are not lowered
        netlistp->foreach([&](const AstMemberRef* mrefp) {
            if (mrefp->varp() && mrefp->access().isWriteOrRW()) {
                m_unmaskable.insert(mrefp->varp());
            }
        });
        netlistp->foreach([&](const AstClass* classp) {
            classp->foreach([&](const AstNodeVarRef* refp) {
                if (refp->varp() && refp->access().isWriteOrRW() && !refp->varp()->isClassMember()
                    && !refp->varp()->isFuncLocal()) {
                    m_unmaskable.insert(refp->varp());
                }
            });
        });
        for (AstNode* modp = netlistp->modulesp(); modp; modp = modp->nextp()) {
            AstNodeModule* const mp = VN_AS(modp, NodeModule);
            if (hasMasks(mp)) createMasks(mp, external.count(mp));
        }
        // Tasks and functions: connections of their calls first, as their arguments change
        netlistp->foreach([&](AstNodeFTaskRef* refp) {
            if (refp->taskp() && m_maskedTasks.count(refp->taskp())) {
                m_connects.emplace(
                    refp, V3Task::taskConnects(refp, refp->taskp()->declsp(), nullptr, false));
            }
        });
        for (const AstNodeFTask* const taskp : m_maskedTasks) {
            createTaskMasks(const_cast<AstNodeFTask*>(taskp));
        }
        m_builder.m_hoist = [this](AstNodeExpr* maskp) { return m_hoister.hoist(maskp); };
        FourStateValueVisitor{netlistp, m_builder, m_hoister};
        m_hoister.m_modp = nullptr;
        m_hoister.m_ftaskp = nullptr;
        m_hoister.m_stmtp = nullptr;
        m_hoister.m_continuous = false;
        iterate(netlistp);
    }
    ~FourStateVisitor() override {
        V3Stats::addStat("FourState, mask variables", m_statMasks);
        V3Stats::addStat("FourState, mask assignments", m_statAssigns);
        V3Stats::addStat("FourState, conditions reading X as false", m_statConds);
        V3Stats::addStat("FourState, assignments with unsupported targets", m_statUnsupportedLhs);
        V3Stats::addStat("FourState, expressions assumed known", m_builder.m_assumedKnown);
        V3Stats::addStat("FourState, formatted values showing X", m_statDisplays);
        V3Stats::addStat("FourState, case statements matching X", m_statCases);
        V3Stats::addStat("FourState, edges including X", m_statEdges);
        V3Stats::addStat("FourState, calls passing masks", m_statCalls);
    }
};

}  // namespace

//######################################################################
// FourState class functions

void V3FourState::fourStateAll(AstNetlist* nodep) {
    UINFO(2, __FUNCTION__ << ":");
    { FourStateVisitor{nodep}; }  // Destruct before checking
    V3Global::dumpCheckGlobalTree("fourstate", 0, dumpTreeEitherLevel() >= 3);
}
