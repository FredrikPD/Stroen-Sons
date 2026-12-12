"use server";

import { clerkClient } from "@clerk/nextjs/server";
import { ensureRole } from "@/server/auth/ensureRole";
import { Role } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { db as prisma } from "@/server/db";

export type Invitation = {
    id: string;
    email: string;
    role: string;
    status: string;
    createdAt: number;
    updatedAt: number;
};

export async function getInvitations() {
    try {
        await ensureRole([Role.ADMIN]);
        const client = await clerkClient();

        const [invitations, expired] = await Promise.all([
            client.invitations.getInvitationList({ status: "pending" }),
            client.invitations.getInvitationList({ status: "expired", limit: 500 })
        ]);

        // Clerk keeps expired invitations forever. Only show the ones that can still be resent:
        // the person is still a PENDING member here and has no newer pending invitation.
        const pendingEmails = new Set(invitations.data.map(inv => inv.emailAddress.toLowerCase()));
        const candidates = expired.data.filter(inv => !pendingEmails.has(inv.emailAddress.toLowerCase()));
        const waitingMembers = candidates.length
            ? await prisma.member.findMany({
                where: { email: { in: candidates.map(inv => inv.emailAddress.toLowerCase()) }, status: "PENDING", clerkId: null, deletedAt: null },
                select: { email: true }
            })
            : [];
        const waitingEmails = new Set(waitingMembers.map(m => m.email));
        const seen = new Set<string>();
        const resendable = candidates
            .sort((a, b) => b.createdAt - a.createdAt)
            .filter(inv => {
                const email = inv.emailAddress.toLowerCase();
                if (!waitingEmails.has(email) || seen.has(email)) return false;
                seen.add(email);
                return true;
            });

        return {
            success: true,
            invitations: [...invitations.data, ...resendable].map((inv: any) => ({
                id: inv.id,
                email: inv.emailAddress,
                role: inv.publicMetadata?.role || "MEMBER",
                status: inv.status,
                createdAt: inv.createdAt,
                updatedAt: inv.updatedAt
            }))
        };
    } catch (error) {
        console.error("Failed to fetch invitations:", error);
        return { success: false, error: "Kunne ikke hente invitasjoner." };
    }
}

export async function revokeInvitation(invitationId: string) {
    try {
        await ensureRole([Role.ADMIN]);
        const client = await clerkClient();

        // 1. Get invitation details to find email
        // Note: Clerk SDK might not support fetching a single invitation easily by ID?
        // documentation says .getInvitationList returns list.
        // But we can just iterate the list we have in memory? No, server action is stateless.
        // Let's list pending invitations and find it.
        const invitations = await client.invitations.getInvitationList({ status: "pending" });
        const invitation = invitations.data.find(inv => inv.id === invitationId);

        if (!invitation) {
            return { success: false, error: "Invitasjonen ble ikke funnet." };
        }

        const email = invitation.emailAddress;

        // 2. Delete pending member from DB
        const deletedMember = await prisma.member.deleteMany({
            where: {
                email: email,
                status: "PENDING"
            }
        });

        console.log(`Deleted ${deletedMember.count} pending members for email ${email}`);

        // 3. Revoke in Clerk
        await client.invitations.revokeInvitation(invitationId);

        revalidatePath("/admin/system/invitations");
        return { success: true };
    } catch (error) {
        console.error("Failed to revoke invitation:", error);
        return { success: false, error: "Kunne ikke trekke tilbake invitasjonen." };
    }
}

export async function resendInvitation(invitationId: string) {
    try {
        await ensureRole([Role.ADMIN]);
        const client = await clerkClient();

        const expired = await client.invitations.getInvitationList({ status: "expired", query: invitationId });
        const invitation = expired.data.find(inv => inv.id === invitationId);
        if (!invitation) {
            return { success: false, error: "Fant ingen utløpt invitasjon å sende på nytt." };
        }

        const email = invitation.emailAddress.toLowerCase();
        const member = await prisma.member.findUnique({ where: { email } });
        if (!member || member.status !== "PENDING" || member.clerkId || member.deletedAt) {
            return { success: false, error: "Personen venter ikke lenger på invitasjon (har registrert seg eller er slettet)." };
        }

        const pending = await client.invitations.getInvitationList({ status: "pending", query: email });
        if (pending.data.some(inv => inv.emailAddress.toLowerCase() === email)) {
            return { success: false, error: "Personen har allerede en gyldig invitasjon." };
        }

        // Same metadata as inviteMember, taken from our DB (the role may have changed since the first invite).
        await client.invitations.createInvitation({
            emailAddress: email,
            publicMetadata: {
                role: member.role,
                roleId: member.userRoleId,
                source: "admin_invite"
            },
            ignoreExisting: true,
        });

        revalidatePath("/admin/users/invitations");
        return { success: true };
    } catch (error) {
        console.error("Failed to resend invitation:", error);
        return { success: false, error: "Kunne ikke sende invitasjonen på nytt." };
    }
}
