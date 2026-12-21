package com.sportverify.user.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.sportverify.user.entity.ClubMember;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

import java.time.LocalDateTime;

/**
 * 跑团成员 Mapper（user_db.club_member，TASK-275）。
 *
 * <p>跑团域用途：一人一团存在性校验（selectOne）、成员列表（selectList）与
 * 退团删除（deleteById）；唯一键 uk_user_club (user_id) 兜底并发加入。</p>
 */
public interface ClubMemberMapper extends BaseMapper<ClubMember> {
    @Insert("INSERT INTO club_membership_period (member_id, user_id, club_id, joined_at) "
            + "VALUES (#{id}, #{userId}, #{clubId}, #{joinedAt})")
    int openMembership(ClubMember member);

    @Update("UPDATE club_membership_period SET ended_at = #{endedAt} WHERE member_id = #{memberId} AND ended_at IS NULL")
    int closeMembership(@Param("memberId") Long memberId, @Param("endedAt") LocalDateTime endedAt);

    @Select("""
            SELECT club_id FROM club_membership_period WHERE user_id = #{userId} AND joined_at <= #{at}
            AND (ended_at IS NULL OR ended_at > #{at}) ORDER BY joined_at DESC, member_id DESC LIMIT 1
            """)
    Long clubAt(@Param("userId") Long userId, @Param("at") LocalDateTime at);
}
